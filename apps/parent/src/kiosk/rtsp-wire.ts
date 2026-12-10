// The RTSP wire format Kiosk Satellite's camera server speaks
// (CameraRtspServer.kt), as pure functions: Digest authentication, the
// reader that splits responses from `$`-interleaved packets, the SDP audio
// track, RTP, RFC 3640 AAC access units and RTCP sender reports. No I/O
// here; rtsp-client.ts drives a TLS socket with them.

export const AAC_FRAME_SAMPLES = 1024;
export const AUDIO_SAMPLE_RATE = 16_000;

/** A response or packet that breaks the protocol; the connection is dropped. */
export class RtspProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RtspProtocolError";
  }
}

// Digest authentication -----------------------------------------------------

export interface DigestChallenge {
  realm: string;
  nonce: string;
}

/**
 * The Digest challenge among a 401's WWW-Authenticate headers, or null when
 * the server offers none (Basic only is refused: it would send the
 * password itself). Only MD5 is accepted, as Kiosk Satellite uses.
 */
export function parseDigestChallenge(values: readonly string[]): DigestChallenge | null {
  for (const value of values) {
    const match = /^\s*Digest\s+(.*)$/is.exec(value);
    if (!match) continue;
    const fields = authFields(match[1] ?? "");
    const algorithm = fields.get("algorithm");
    if (algorithm !== undefined && algorithm.toUpperCase() !== "MD5") continue;
    const realm = fields.get("realm");
    const nonce = fields.get("nonce");
    if (realm === undefined || !nonce) continue;
    // They are quoted back in the Authorization header.
    if (/["\\\r\n]/.test(realm) || /["\\\r\n]/.test(nonce)) continue;
    return { realm, nonce };
  }
  return null;
}

function authFields(text: string): Map<string, string> {
  const fields = new Map<string, string>();
  for (const m of text.matchAll(/([a-zA-Z]+)=(?:"([^"]*)"|([^,\s]+))/g)) {
    fields.set((m[1] ?? "").toLowerCase(), m[2] ?? m[3] ?? "");
  }
  return fields;
}

export function md5Hex(text: string): string {
  return new Bun.CryptoHasher("md5").update(text).digest("hex");
}

/**
 * An RFC 2617 Digest Authorization header without `qop`, `nc` or `cnonce`:
 * Kiosk Satellite refuses any request that carries `qop`. The password
 * goes into the hash only.
 */
export function digestAuthorization(a: {
  username: string;
  password: string;
  challenge: DigestChallenge;
  method: string;
  uri: string;
}): string {
  const { realm, nonce } = a.challenge;
  const ha1 = md5Hex(`${a.username}:${realm}:${a.password}`);
  const ha2 = md5Hex(`${a.method}:${a.uri}`);
  const response = md5Hex(`${ha1}:${nonce}:${ha2}`);
  return (
    `Digest username="${a.username}", realm="${realm}", nonce="${nonce}", ` +
    `uri="${a.uri}", response="${response}", algorithm=MD5`
  );
}

// Reading the stream --------------------------------------------------------

export interface RtspResponse {
  kind: "response";
  status: number;
  reason: string;
  /** Lower-case names; a repeated header keeps every value. */
  headers: Map<string, string[]>;
  body: string;
}

export interface InterleavedPacket {
  kind: "packet";
  channel: number;
  payload: Uint8Array;
}

export type RtspMessage = RtspResponse | InterleavedPacket;

export function header(response: RtspResponse, name: string): string | undefined {
  return response.headers.get(name.toLowerCase())?.[0];
}

const MAX_HEAD_BYTES = 16 * 1024;
const MAX_BODY_BYTES = 64 * 1024;
const HEAD_END = Uint8Array.of(13, 10, 13, 10);

/**
 * Splits the bytes a server sends into RTSP responses and `$`-interleaved
 * packets, in order. It holds at most `maxBytes` of unread input, and
 * zeroes bytes once they are consumed, so audio does not linger in it.
 */
export class RtspReader {
  private buf: Uint8Array;
  private start = 0;
  private end = 0;

  constructor(private readonly maxBytes = 1024 * 1024) {
    this.buf = new Uint8Array(64 * 1024);
  }

  push(chunk: Uint8Array): RtspMessage[] {
    this.append(chunk);
    const out: RtspMessage[] = [];
    for (;;) {
      const message = this.next();
      if (!message) break;
      out.push(message);
    }
    if (this.start === this.end) this.start = this.end = 0;
    return out;
  }

  /** Zeroes everything held. */
  wipe(): void {
    this.buf.fill(0);
    this.start = this.end = 0;
  }

  private append(chunk: Uint8Array): void {
    if (this.end + chunk.length > this.buf.length) {
      const held = this.end - this.start;
      if (held + chunk.length > this.buf.length) {
        const size = Math.max(this.buf.length * 2, held + chunk.length);
        if (size > this.maxBytes) throw new RtspProtocolError("The server sent too much at once.");
        const bigger = new Uint8Array(size);
        bigger.set(this.buf.subarray(this.start, this.end));
        this.buf.fill(0);
        this.buf = bigger;
      } else {
        this.buf.copyWithin(0, this.start, this.end);
        this.buf.fill(0, held, this.end);
      }
      this.start = 0;
      this.end = held;
    }
    this.buf.set(chunk, this.end);
    this.end += chunk.length;
  }

  private consume(n: number): void {
    this.buf.fill(0, this.start, this.start + n);
    this.start += n;
  }

  private next(): RtspMessage | null {
    const held = this.end - this.start;
    if (held === 0) return null;
    if (this.buf[this.start] === 0x24) {
      if (held < 4) return null;
      const length = ((this.buf[this.start + 2] ?? 0) << 8) | (this.buf[this.start + 3] ?? 0);
      if (held < 4 + length) return null;
      const channel = this.buf[this.start + 1] ?? 0;
      const payload = this.buf.slice(this.start + 4, this.start + 4 + length);
      this.consume(4 + length);
      return { kind: "packet", channel, payload };
    }
    const prefix = "RTSP/1.0 ";
    const seen = Math.min(held, prefix.length);
    for (let i = 0; i < seen; i++) {
      if (this.buf[this.start + i] !== prefix.charCodeAt(i)) {
        throw new RtspProtocolError("The server's answer is not RTSP.");
      }
    }
    const view = this.buf.subarray(this.start, this.end);
    const headEnd = indexOf(view, HEAD_END);
    if (headEnd < 0) {
      if (held > MAX_HEAD_BYTES) throw new RtspProtocolError("The server's headers are too long.");
      return null;
    }
    const lines = new TextDecoder().decode(view.subarray(0, headEnd)).split("\r\n");
    const status = /^RTSP\/1\.0 (\d{3})(?: (.*))?$/.exec(lines[0] ?? "");
    if (!status) throw new RtspProtocolError("The server's status line is not RTSP.");
    const headers = new Map<string, string[]>();
    for (const line of lines.slice(1)) {
      const colon = line.indexOf(":");
      if (colon <= 0) continue;
      const key = line.slice(0, colon).trim().toLowerCase();
      headers.set(key, [...(headers.get(key) ?? []), line.slice(colon + 1).trim()]);
    }
    const length = Number(headers.get("content-length")?.[0] ?? "0");
    if (!Number.isInteger(length) || length < 0 || length > MAX_BODY_BYTES) {
      throw new RtspProtocolError("The server's Content-Length is not valid.");
    }
    const total = headEnd + 4 + length;
    if (held < total) return null;
    const body = new TextDecoder().decode(view.subarray(headEnd + 4, total));
    this.consume(total);
    return {
      kind: "response",
      status: Number(status[1]),
      reason: status[2] ?? "",
      headers,
      body,
    };
  }
}

function indexOf(haystack: Uint8Array, needle: Uint8Array): number {
  outer: for (let i = 0; i + needle.length <= haystack.length; i++) {
    for (let j = 0; j < needle.length; j++) if (haystack[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

// SDP -------------------------------------------------------------------------

export interface AudioTrack {
  payloadType: number;
  /** The track's absolute URL, for SETUP. */
  controlUrl: string;
  /** The MPEG-4 AudioSpecificConfig from `config=`, as hex and bytes. */
  configHex: string;
  config: Uint8Array;
  sampleRate: number;
  channels: number;
}

/** Why an SDP has no audio Wakewright can use. */
export class AudioTrackError extends Error {
  constructor(
    readonly code: "no_audio" | "unsupported_audio" | "bad_response",
    message: string,
  ) {
    super(message);
    this.name = "AudioTrackError";
  }
}

/**
 * The audio track of a DESCRIBE answer: AAC-LC in RFC 3640 AAC-hbr mode,
 * 16 kHz mono, as Kiosk Satellite sends it. `base` is the Content-Base the
 * track's control URL is relative to; both must be on the same server
 * (scheme, host and port) as `requestUrl`, the URL that was described.
 */
export function parseAudioTrack(sdp: string, base: string, requestUrl: string): AudioTrack {
  const request = new URL(requestUrl);
  const sameServer = (url: URL) => url.protocol === request.protocol && url.host === request.host;
  let baseUrl: URL;
  try {
    baseUrl = new URL(base);
  } catch {
    throw new AudioTrackError("bad_response", "The stream's Content-Base is not a URL.");
  }
  if (!sameServer(baseUrl)) {
    throw new AudioTrackError(
      "bad_response",
      "The stream's Content-Base points at another server.",
    );
  }
  const sections: string[][] = [[]];
  for (const line of sdp.split(/\r?\n/)) {
    if (line.startsWith("m=")) sections.push([]);
    sections.at(-1)?.push(line);
  }
  const audio = sections.find((s) => s[0]?.startsWith("m=audio "));
  if (!audio) {
    throw new AudioTrackError(
      "no_audio",
      "The camera stream has no audio track. Turn on audio for the camera stream in Kiosk Satellite.",
    );
  }
  const types = (audio[0] ?? "").split(" ").slice(3).map(Number);
  const attribute = (name: string, pt: number) =>
    audio
      .find((l) => l.startsWith(`a=${name}:${pt} `))
      ?.slice(`a=${name}:${pt} `.length)
      .trim();
  const payloadType = types.find((pt) => /^MPEG4-GENERIC\//i.test(attribute("rtpmap", pt) ?? ""));
  if (payloadType === undefined) {
    throw new AudioTrackError("unsupported_audio", "The stream's audio is not MPEG-4 AAC.");
  }
  const [, rate, channels = "1"] = (attribute("rtpmap", payloadType) ?? "").split("/");
  const fmtp = new Map(
    (attribute("fmtp", payloadType) ?? "")
      .split(";")
      .map((p) => p.trim().split("="))
      .filter((kv): kv is [string, string] => kv.length === 2)
      .map(([k, v]) => [k.toLowerCase(), v.trim()]),
  );
  const configHex = (fmtp.get("config") ?? "").toLowerCase();
  const unsupported =
    Number(rate) !== AUDIO_SAMPLE_RATE ||
    Number(channels) !== 1 ||
    fmtp.get("mode")?.toLowerCase() !== "aac-hbr" ||
    fmtp.get("sizelength") !== "13" ||
    fmtp.get("indexlength") !== "3" ||
    (fmtp.get("indexdeltalength") ?? "3") !== "3" ||
    (fmtp.get("constantduration") ?? "1024") !== "1024" ||
    !/^(?:[0-9a-f]{2})+$/.test(configHex);
  if (unsupported) {
    throw new AudioTrackError(
      "unsupported_audio",
      `The stream's audio is not 16 kHz mono AAC-hbr (${attribute("rtpmap", payloadType)}).`,
    );
  }
  const config = Uint8Array.fromHex(configHex);
  const asc = parseAudioSpecificConfig(config);
  if (asc.objectType !== 2 || asc.sampleRate !== AUDIO_SAMPLE_RATE || asc.channels !== 1) {
    throw new AudioTrackError(
      "unsupported_audio",
      `The stream's audio is not AAC-LC 16 kHz mono (config=${configHex}).`,
    );
  }
  const control = audio.find((l) => l.startsWith("a=control:"))?.slice("a=control:".length);
  if (!control) throw new AudioTrackError("bad_response", "The audio track has no control URL.");
  const controlUrl = new URL(control.trim(), baseUrl);
  if (!sameServer(controlUrl)) {
    throw new AudioTrackError("bad_response", "The audio track points at another server.");
  }
  return {
    payloadType,
    controlUrl: controlUrl.href,
    configHex,
    config,
    sampleRate: AUDIO_SAMPLE_RATE,
    channels: 1,
  };
}

const SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,
];

/** The MPEG-4 AudioSpecificConfig's object type, sample rate and channels. */
export function parseAudioSpecificConfig(config: Uint8Array): {
  objectType: number;
  sampleRateIndex: number;
  sampleRate: number | null;
  channels: number;
} {
  if (config.length < 2)
    return { objectType: 0, sampleRateIndex: 15, sampleRate: null, channels: 0 };
  const bits = ((config[0] ?? 0) << 8) | (config[1] ?? 0);
  const objectType = bits >> 11;
  const sampleRateIndex = (bits >> 7) & 0x0f;
  const channels = (bits >> 3) & 0x0f;
  return {
    objectType,
    sampleRateIndex,
    sampleRate: SAMPLE_RATES[sampleRateIndex] ?? null,
    channels,
  };
}

// RTP and RFC 3640 -------------------------------------------------------------

export interface RtpPacket {
  payloadType: number;
  marker: boolean;
  sequence: number;
  timestamp: number;
  ssrc: number;
  payload: Uint8Array;
}

export function parseRtp(packet: Uint8Array): RtpPacket | null {
  if (packet.length < 12 || (packet[0] ?? 0) >> 6 !== 2) return null;
  const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
  const b0 = view.getUint8(0);
  const b1 = view.getUint8(1);
  let offset = 12 + 4 * (b0 & 0x0f);
  if (b0 & 0x10) {
    if (packet.length < offset + 4) return null;
    offset += 4 + 4 * view.getUint16(offset + 2);
  }
  let end = packet.length;
  if (b0 & 0x20) end -= view.getUint8(packet.length - 1);
  if (offset > end) return null;
  return {
    payloadType: b1 & 0x7f,
    marker: (b1 & 0x80) !== 0,
    sequence: view.getUint16(2),
    timestamp: view.getUint32(4),
    ssrc: view.getUint32(8),
    payload: packet.subarray(offset, end),
  };
}

export interface AccessUnit {
  /** The RTP timestamp of this AU (16 kHz clock), unsigned 32-bit. */
  rtpTimestamp: number;
  data: Uint8Array;
}

/**
 * Turns RTP payloads in RFC 3640 AAC-hbr mode (13-bit size, 3-bit index,
 * so 16-bit AU headers) into raw AAC access units. It handles several AUs
 * in one packet and one AU fragmented across packets, which Kiosk
 * Satellite does for any AU over 1,196 bytes (each fragment repeats the AU
 * header with the whole AU's size; the last one has the marker bit).
 */
export class AacDepacketizer {
  private pending: { timestamp: number; data: Uint8Array; filled: number } | null = null;
  /** AUs dropped because a fragment was missing. */
  dropped = 0;

  push(rtp: RtpPacket): AccessUnit[] {
    const p = rtp.payload;
    if (p.length < 2) return this.fail();
    const headerBits = ((p[0] ?? 0) << 8) | (p[1] ?? 0);
    if (headerBits === 0 || headerBits % 16 !== 0) return this.fail();
    const count = headerBits / 16;
    const dataStart = 2 + count * 2;
    if (p.length < dataStart) return this.fail();
    const sizes: number[] = [];
    for (let i = 0; i < count; i++) {
      sizes.push((((p[2 + i * 2] ?? 0) << 8) | (p[3 + i * 2] ?? 0)) >> 3);
    }
    const available = p.length - dataStart;
    const first = sizes[0] ?? 0;

    if (count === 1 && (first > available || this.pending)) {
      return this.fragment(rtp, first, p.subarray(dataStart));
    }
    // Whole AUs: a fragment still waiting for its rest will never get it.
    this.drop();
    if (sizes.reduce((a, b) => a + b, 0) > available) return this.fail();
    const out: AccessUnit[] = [];
    let at = dataStart;
    sizes.forEach((size, i) => {
      out.push({
        rtpTimestamp: (rtp.timestamp + i * AAC_FRAME_SAMPLES) >>> 0,
        data: p.slice(at, at + size),
      });
      at += size;
    });
    return out;
  }

  private fragment(rtp: RtpPacket, size: number, data: Uint8Array): AccessUnit[] {
    const pending = this.pending;
    if (pending && (pending.timestamp !== rtp.timestamp || pending.data.length !== size)) {
      this.drop();
      return this.fragment(rtp, size, data);
    }
    const current = pending ?? { timestamp: rtp.timestamp, data: new Uint8Array(size), filled: 0 };
    this.pending = current;
    if (current.filled + data.length > size) return this.fail();
    current.data.set(data, current.filled);
    current.filled += data.length;
    if (current.filled === size) {
      this.pending = null;
      return [{ rtpTimestamp: current.timestamp, data: current.data }];
    }
    if (rtp.marker) return this.fail();
    return [];
  }

  private drop(): void {
    if (this.pending) {
      this.pending.data.fill(0);
      this.pending = null;
      this.dropped++;
    }
  }

  private fail(): AccessUnit[] {
    this.drop();
    this.dropped++;
    return [];
  }

  reset(): void {
    this.drop();
  }
}

// RTCP ------------------------------------------------------------------------

export interface SenderReport {
  ssrc: number;
  /** The sender's wall clock (NTP timestamp) as Unix milliseconds. */
  wallMs: number;
  rtpTimestamp: number;
}

const NTP_UNIX_OFFSET_S = 2_208_988_800;

/** The sender report in an RTCP compound packet, if it has one. */
export function parseSenderReport(packet: Uint8Array): SenderReport | null {
  const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
  let at = 0;
  while (at + 4 <= packet.length) {
    if (view.getUint8(at) >> 6 !== 2) return null;
    const type = view.getUint8(at + 1);
    const length = (view.getUint16(at + 2) + 1) * 4;
    if (type === 200 && at + 20 <= packet.length) {
      const seconds = view.getUint32(at + 8);
      const fraction = view.getUint32(at + 12);
      return {
        ssrc: view.getUint32(at + 4),
        wallMs: (seconds - NTP_UNIX_OFFSET_S) * 1000 + (fraction * 1000) / 2 ** 32,
        rtpTimestamp: view.getUint32(at + 16),
      };
    }
    at += length;
  }
  return null;
}
