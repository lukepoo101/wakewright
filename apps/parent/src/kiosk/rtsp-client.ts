import { timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import tls from "node:tls";
import {
  AacDepacketizer,
  type AudioTrack,
  AudioTrackError,
  type DigestChallenge,
  digestAuthorization,
  header,
  parseAudioTrack,
  parseDigestChallenge,
  parseRtp,
  parseSenderReport,
  RtspProtocolError,
  RtspReader,
  type RtspResponse,
} from "./rtsp-wire.ts";

// An audio-only RTSPS client for Kiosk Satellite's camera stream
// (CameraRtspServer.kt), for the pre-wake ring (ADR 0022).
//
// - TLS only (1.2 or 1.3). With a pinned SHA-256 fingerprint, the leaf
//   certificate must match it exactly; without one, it must chain to a
//   trusted CA and name the host. Either way the check runs before a byte
//   of RTSP is written, so credentials never reach an unverified server.
// - Digest MD5 only, without qop (Kiosk Satellite refuses qop). A server
//   that offers only Basic is refused.
// - DESCRIBE, then SETUP of the audio track alone over TCP interleaving
//   (channels 0-1): video is never set up. PLAY, then GET_PARAMETER every
//   30 s; its answer is the liveness signal, since the audio legitimately
//   stops while the tablet's microphone is paused.
// - The URL is always rtsps://<host from the device's address>:<port>/camera.

export type RtspErrorCode =
  | "unreachable"
  | "timeout"
  | "tls_failed"
  | "tls_untrusted"
  | "tls_pin_mismatch"
  | "auth_failed"
  | "auth_unsupported"
  | "not_found"
  | "unavailable"
  | "no_audio"
  | "unsupported_audio"
  | "bad_response"
  | "session_lost"
  | "closed";

export class RtspError extends Error {
  constructor(
    readonly code: RtspErrorCode,
    message: string,
    /** The server's leaf certificate, when the handshake got that far. */
    readonly fingerprintSha256: string | null = null,
  ) {
    super(message);
    this.name = "RtspError";
  }
}

export const RTSP_PATH = "/camera";

export interface RtspTarget {
  /** Host name or IP address, from the device's address. */
  host: string;
  port: number;
  username: string;
  password: string;
  /** Lowercase hex SHA-256 of the leaf certificate, or null to verify against CAs. */
  tlsFingerprintSha256: string | null;
}

export interface RtspClientOptions {
  /** Connect, TLS and each request (DESCRIBE waits longer: the camera starts). */
  timeoutMs?: number;
  describeTimeoutMs?: number;
  keepaliveMs?: number;
  /** Trusted CAs instead of the system's (tests). */
  ca?: string[];
}

const DEFAULTS = { timeoutMs: 10_000, describeTimeoutMs: 20_000, keepaliveMs: 30_000 };
/** How long a closed session's socket may take to flush its TEARDOWN. */
const CLOSE_GRACE_MS = 500;

export type TlsTrust = "ca" | "pinned";

/** The handlers of a playing session. Called only until the session closes. */
export interface AudioHandlers {
  onUnit(data: Uint8Array, rtpTimestamp: number): void;
  /** The RTP source changed: the timeline restarts. */
  onDiscontinuity(): void;
  onSenderReport(rtpTimestamp: number, deviceWallMs: number): void;
}

export function rtspUrl(host: string, port: number): string {
  return `rtsps://${isIP(host) === 6 ? `[${host}]` : host}:${port}${RTSP_PATH}`;
}

export function sha256Hex(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

/** Accepts `AA:BB:…` or plain hex; returns 64 lowercase hex digits, or null. */
export function normaliseFingerprint(text: string): string | null {
  const hex = text.trim().replace(/[\s:]/g, "").toLowerCase();
  return /^[0-9a-f]{64}$/.test(hex) ? hex : null;
}

function sameFingerprint(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

const CERT_ERRORS = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "CERT_UNTRUSTED",
  "CERT_REJECTED",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);
const UNREACHABLE = new Set([
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EADDRNOTAVAIL",
]);

/**
 * Opens a verified TLS connection. With a pin, the CA check is replaced by
 * an exact match of the leaf certificate; without one, Node's CA and host
 * name checks apply and an untrusted certificate is refused in the
 * handshake.
 */
export function openTls(
  target: Pick<RtspTarget, "host" | "port" | "tlsFingerprintSha256">,
  options: RtspClientOptions = {},
): Promise<{ socket: tls.TLSSocket; fingerprintSha256: string; trust: TlsTrust }> {
  const timeoutMs = options.timeoutMs ?? DEFAULTS.timeoutMs;
  const pin = target.tlsFingerprintSha256;
  return new Promise((resolve, reject) => {
    const socket = tls.connect({
      host: target.host,
      port: target.port,
      servername: isIP(target.host) ? undefined : target.host,
      minVersion: "TLSv1.2",
      rejectUnauthorized: pin === null,
      ca: options.ca,
    });
    const fail = (error: RtspError) => {
      clearTimeout(timer);
      socket.destroy();
      reject(error);
    };
    const timer = setTimeout(
      () =>
        fail(new RtspError("timeout", "The device did not complete the TLS handshake in time.")),
      timeoutMs,
    );
    socket.once("error", (error: Error & { code?: string }) => {
      const code = error.code ?? "";
      if (UNREACHABLE.has(code)) {
        fail(new RtspError("unreachable", `Cannot connect to the RTSPS port (${code}).`));
      } else if (CERT_ERRORS.has(code)) {
        fail(
          new RtspError(
            "tls_untrusted",
            `The device's certificate is not trusted (${code}). Pin its fingerprint after checking it.`,
          ),
        );
      } else {
        fail(
          new RtspError(
            "tls_failed",
            `The TLS handshake failed (${code || error.message}). Is RTSPS (TLS) turned on in Kiosk Satellite?`,
          ),
        );
      }
    });
    socket.once("secureConnect", () => {
      const cert = socket.getPeerCertificate();
      if (!cert?.raw) return fail(new RtspError("tls_failed", "The device sent no certificate."));
      const fingerprintSha256 = sha256Hex(cert.raw);
      if (pin !== null && !sameFingerprint(fingerprintSha256, pin)) {
        return fail(
          new RtspError(
            "tls_pin_mismatch",
            "The device's certificate does not match the pinned fingerprint.",
            fingerprintSha256,
          ),
        );
      }
      if (pin === null && !socket.authorized) {
        return fail(
          new RtspError(
            "tls_untrusted",
            "The device's certificate is not trusted.",
            fingerprintSha256,
          ),
        );
      }
      clearTimeout(timer);
      socket.removeAllListeners("error");
      resolve({ socket, fingerprintSha256, trust: pin === null ? "ca" : "pinned" });
    });
  });
}

/**
 * Reads the leaf certificate's fingerprint without trusting it or sending
 * anything, so the user can compare it with the one Kiosk Satellite shows
 * before pinning it.
 */
export function inspectCertificate(
  host: string,
  port: number,
  options: RtspClientOptions = {},
): Promise<string | null> {
  return new Promise((resolve) => {
    const socket = tls.connect({
      host,
      port,
      servername: isIP(host) ? undefined : host,
      minVersion: "TLSv1.2",
      rejectUnauthorized: false,
    });
    const done = (value: string | null) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => done(null), options.timeoutMs ?? DEFAULTS.timeoutMs);
    socket.once("error", () => done(null));
    socket.once("secureConnect", () => {
      const raw = socket.getPeerCertificate()?.raw;
      done(raw ? sha256Hex(raw) : null);
    });
  });
}

interface Pending {
  resolve(response: RtspResponse): void;
  reject(error: RtspError): void;
  timer: ReturnType<typeof setTimeout>;
}

/** One RTSP connection: requests in order, interleaved packets to the handlers. */
export class RtspSession {
  readonly fingerprintSha256: string;
  readonly trust: TlsTrust;
  /** Resolves when the session ends: with the reason, or null when close() ended it. */
  readonly ended: Promise<RtspError | null>;
  track: AudioTrack | null = null;

  private readonly url: string;
  private readonly reader = new RtspReader();
  private readonly pending = new Map<number, Pending>();
  private readonly depacketizer = new AacDepacketizer();
  private challenge: DigestChallenge | null = null;
  private session: string | null = null;
  private cseq = 0;
  private channel = 0;
  private ssrc: number | null = null;
  private keepalive: ReturnType<typeof setInterval> | null = null;
  private finished = false;
  private finish!: (reason: RtspError | null) => void;

  private constructor(
    private readonly socket: tls.TLSSocket,
    private readonly target: RtspTarget,
    private readonly options: RtspClientOptions,
    opened: { fingerprintSha256: string; trust: TlsTrust },
    private handlers: AudioHandlers | null,
  ) {
    this.fingerprintSha256 = opened.fingerprintSha256;
    this.trust = opened.trust;
    this.url = rtspUrl(target.host, target.port);
    this.ended = new Promise((resolve) => {
      this.finish = resolve;
    });
    socket.on("data", (chunk: Uint8Array) => this.receive(chunk));
    socket.on("error", () =>
      this.end(new RtspError("closed", "The connection to the device failed.")),
    );
    socket.on("close", () => this.end(new RtspError("closed", "The device closed the stream.")));
  }

  /** Connects and authenticates, and reads the audio track (DESCRIBE). */
  static async connect(
    target: RtspTarget,
    options: RtspClientOptions = {},
    handlers: AudioHandlers | null = null,
  ): Promise<RtspSession> {
    if (!target.username || !target.password) {
      throw new RtspError("auth_failed", "RTSPS needs a username and password.");
    }
    const opened = await openTls(target, options);
    const session = new RtspSession(opened.socket, target, options, opened, handlers);
    try {
      await session.describe();
      return session;
    } catch (error) {
      session.close();
      throw error;
    }
  }

  /** Sets up the audio track only. */
  async setup(): Promise<void> {
    const track = this.track as AudioTrack;
    const response = await this.request("SETUP", track.controlUrl, {
      Transport: "RTP/AVP/TCP;unicast;interleaved=0-1",
    });
    const session = header(response, "session")?.split(";")[0]?.trim();
    if (!session) throw new RtspError("bad_response", "The device's SETUP answer has no session.");
    this.session = session;
    const channels = /interleaved=(\d+)-(\d+)/.exec(header(response, "transport") ?? "");
    this.channel = channels ? Number(channels[1]) : 0;
  }

  /** Starts the audio and the keepalive. */
  async play(): Promise<void> {
    await this.request("PLAY", this.url, { Range: "npt=0.000-" });
    const every = this.options.keepaliveMs ?? DEFAULTS.keepaliveMs;
    this.keepalive = setInterval(() => {
      this.request("GET_PARAMETER", this.url).catch((error: RtspError) => this.end(error));
    }, every);
  }

  /** Ends the session at once: TEARDOWN if possible, then the socket closes. */
  close(): void {
    if (this.finished) return;
    if (this.session && this.challenge && !this.socket.destroyed) {
      try {
        this.socket.write(this.encode("TEARDOWN", this.url, {}));
      } catch {
        // Closing anyway.
      }
    }
    this.end(null);
  }

  private async describe(): Promise<void> {
    const response = await this.request(
      "DESCRIBE",
      this.url,
      { Accept: "application/sdp" },
      this.options.describeTimeoutMs ?? DEFAULTS.describeTimeoutMs,
    );
    // A server that answers without a challenge has no credentials set:
    // Wakewright connects only to an authenticated stream.
    if (!this.challenge) {
      throw new RtspError(
        "auth_unsupported",
        "The device did not ask for Digest authentication; set a streaming username and password in Kiosk Satellite.",
      );
    }
    const base = header(response, "content-base") ?? `${this.url}/`;
    try {
      this.track = parseAudioTrack(response.body, base, this.url);
    } catch (error) {
      if (error instanceof AudioTrackError) throw new RtspError(error.code, error.message);
      throw new RtspError("bad_response", "The device's stream description is not valid.");
    }
  }

  private end(reason: RtspError | null): void {
    if (this.finished) return;
    this.finished = true;
    this.handlers = null;
    if (this.keepalive) clearInterval(this.keepalive);
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(reason ?? new RtspError("closed", "The session was closed."));
    }
    this.pending.clear();
    this.depacketizer.reset();
    this.reader.wipe();
    // end() flushes a TEARDOWN; anything the device still sends is dropped
    // unread (receive() returns at once) until the socket is destroyed.
    this.socket.end();
    setTimeout(() => this.socket.destroy(), CLOSE_GRACE_MS).unref();
    this.finish(reason);
  }

  private encode(method: string, uri: string, headers: Record<string, string>): string {
    const lines = [`${method} ${uri} RTSP/1.0`, `CSeq: ${++this.cseq}`, "User-Agent: Wakewright"];
    if (this.challenge) {
      const { username, password } = this.target;
      lines.push(
        `Authorization: ${digestAuthorization({ username, password, challenge: this.challenge, method, uri })}`,
      );
    }
    if (this.session) lines.push(`Session: ${this.session}`);
    for (const [k, v] of Object.entries(headers)) lines.push(`${k}: ${v}`);
    return `${lines.join("\r\n")}\r\n\r\n`;
  }

  private send(
    method: string,
    uri: string,
    headers: Record<string, string>,
    timeoutMs: number,
  ): Promise<RtspResponse> {
    if (this.finished) return Promise.reject(new RtspError("closed", "The session is closed."));
    const text = this.encode(method, uri, headers);
    const cseq = this.cseq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(cseq);
        const error = new RtspError("timeout", `The device did not answer ${method} in time.`);
        reject(error);
        this.end(error);
      }, timeoutMs);
      this.pending.set(cseq, { resolve, reject, timer });
      this.socket.write(text);
    });
  }

  private async request(
    method: string,
    uri: string,
    headers: Record<string, string> = {},
    timeoutMs = this.options.timeoutMs ?? DEFAULTS.timeoutMs,
  ): Promise<RtspResponse> {
    let response = await this.send(method, uri, headers, timeoutMs);
    if (response.status === 401) {
      const challenge = parseDigestChallenge(response.headers.get("www-authenticate") ?? []);
      if (!challenge) {
        throw new RtspError(
          "auth_unsupported",
          "The device does not offer Digest authentication; Wakewright will not send the password in clear.",
        );
      }
      const retried = this.challenge?.nonce === challenge.nonce;
      this.challenge = challenge;
      if (!retried) response = await this.send(method, uri, headers, timeoutMs);
    }
    if (response.status === 200) return response;
    throw statusError(method, response);
  }

  private receive(chunk: Uint8Array): void {
    if (this.finished) {
      chunk.fill(0);
      return;
    }
    let messages: ReturnType<RtspReader["push"]>;
    try {
      messages = this.reader.push(chunk);
    } catch (error) {
      const message = error instanceof RtspProtocolError ? error.message : "Unreadable data.";
      this.end(new RtspError("bad_response", message));
      return;
    } finally {
      chunk.fill(0);
    }
    for (const message of messages) {
      if (this.finished) return;
      if (message.kind === "response") {
        const cseq = Number(header(message, "cseq"));
        const pending = this.pending.get(cseq);
        if (!pending) continue;
        this.pending.delete(cseq);
        clearTimeout(pending.timer);
        pending.resolve(message);
      } else if (message.channel === this.channel) {
        this.audio(message.payload);
      } else if (message.channel === this.channel + 1) {
        const report = parseSenderReport(message.payload);
        if (report && report.ssrc === this.ssrc) {
          this.handlers?.onSenderReport(report.rtpTimestamp, report.wallMs);
        }
      }
    }
  }

  private audio(packet: Uint8Array): void {
    const rtp = parseRtp(packet);
    if (!rtp || rtp.payloadType !== this.track?.payloadType) return;
    if (this.ssrc !== rtp.ssrc) {
      if (this.ssrc !== null) this.handlers?.onDiscontinuity();
      this.ssrc = rtp.ssrc;
      this.depacketizer.reset();
    }
    for (const unit of this.depacketizer.push(rtp)) {
      this.handlers?.onUnit(unit.data, unit.rtpTimestamp);
    }
    packet.fill(0);
  }
}

function statusError(method: string, response: RtspResponse): RtspError {
  const what = `${method} answered ${response.status} ${response.reason}`.trim();
  switch (response.status) {
    case 401:
      return new RtspError("auth_failed", "The device rejected the RTSP username or password.");
    case 404:
      return new RtspError("not_found", `The device has no ${RTSP_PATH} stream (${what}).`);
    case 503:
      return new RtspError(
        "unavailable",
        "The device's camera stream could not start. Check the camera in Kiosk Satellite.",
      );
    case 454:
      return new RtspError("session_lost", `The device lost the RTSP session (${what}).`);
    default:
      return new RtspError("bad_response", `Unexpected answer: ${what}.`);
  }
}

export interface ProbeResult {
  fingerprintSha256: string;
  trust: TlsTrust;
  audio: { codec: string; sampleRate: number; channels: number; config: string };
}

/**
 * Connects, authenticates, reads the audio track and sets it up, then
 * tears down: what "Test" in the device form checks. An untrusted
 * certificate (with no pin) is reported with its fingerprint, read by a
 * second handshake that sends nothing, so the user can pin it.
 */
export async function probeRtsp(
  target: RtspTarget,
  options: RtspClientOptions = {},
): Promise<ProbeResult> {
  let session: RtspSession | null = null;
  try {
    session = await RtspSession.connect(target, options);
    await session.setup();
    const track = session.track as AudioTrack;
    return {
      fingerprintSha256: session.fingerprintSha256,
      trust: session.trust,
      audio: {
        codec: "MPEG4-GENERIC",
        sampleRate: track.sampleRate,
        channels: track.channels,
        config: track.configHex,
      },
    };
  } catch (error) {
    if (error instanceof RtspError && error.code === "tls_untrusted" && !error.fingerprintSha256) {
      const seen = await inspectCertificate(target.host, target.port, options);
      throw new RtspError(error.code, error.message, seen);
    }
    throw error;
  } finally {
    session?.close();
  }
}
