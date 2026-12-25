import type { Database } from "bun:sqlite";
import { type DeviceRow, getDevice, rtspDevices } from "../db/devices.ts";
import { type Devices, describeError } from "../devices.ts";
import type { Logger } from "../log.ts";
import {
  type ProbeResult,
  probeRtsp,
  type RtspClientOptions,
  RtspError,
  RtspSession,
  type RtspTarget,
} from "./rtsp-client.ts";
import { RtspRing } from "./rtsp-ring.ts";

// The pre-wake ring's lifecycle (ADR 0022): one RTSPS audio connection and
// one RAM ring per device that has it turned on, while collection is not
// paused. It runs beside the collector and never touches clip polling.
//
// - sync() makes the connections match the settings: a device turned off
//   or removed, or collection paused, closes its connection at once and
//   zeroes its ring; a changed setting reconnects with an empty ring.
// - A dropped connection (the tablet restarted, Wi-Fi, a 503 while the
//   camera starts) is retried with backoff, 2 s doubling to 2 minutes; a
//   failure the user has to fix (password, certificate, no audio track)
//   waits at least a minute between tries. The ring keeps what it holds
//   across a reconnect, as a separate run, until no clip can match it any
//   more: STALE_MS after the last audio came, it is zeroed.
// - Nothing from the stream is logged or stored.
// - Whenever a device's feed stops, `onFeedStopped` listeners hear of it, so
//   the pre-wake slicer drops what it holds for that device (prewake.ts).

export type RtspState = "off" | "connecting" | "connected" | "paused" | "error";

export interface RtspStatus {
  state: RtspState;
  /** Seconds of contiguous audio buffered, ending now. */
  bufferedSeconds: number;
  lastError: { code: string; message: string } | null;
  connectedSince: string | null;
}

export const RTSP_DEFAULT_PORT = 8554;
export const RTSP_DEFAULT_PRE_ROLL_SECONDS = 30;

const MIN_BACKOFF_MS = 2000;
const MAX_BACKOFF_MS = 2 * 60_000;
/** After this long connected, the next drop starts the backoff again. */
const STABLE_MS = 60_000;
/**
 * Audio is dropped once nothing newer has come for this long: the stream is
 * down, or the tablet's microphone is in use elsewhere. Until then a clip
 * collected late (polls back off for up to 5 minutes) can still match it.
 */
export const STALE_MS = 6 * 60_000;
const STALE_CHECK_MS = 30_000;
const USER_FIX_BACKOFF_MS = 60_000;
const USER_FIX_CODES = new Set([
  "auth_failed",
  "auth_unsupported",
  "tls_untrusted",
  "tls_pin_mismatch",
  "no_audio",
  "unsupported_audio",
  "not_found",
  "secret_unreadable",
]);

export interface RtspManagerOptions {
  db: Database;
  devices: Devices;
  log: Logger;
  /** Whether collection is paused now. */
  paused: () => boolean;
  now?: () => number;
  /** A clock that never jumps, for durations; performance.now by default. */
  monotonic?: () => number;
  client?: RtspClientOptions;
  /** Backoff bounds, shortened by tests. */
  backoff?: { minMs: number; maxMs: number; userFixMs: number };
}

/** The settings a connection was made with; any change reconnects. */
function signature(device: DeviceRow): string {
  return JSON.stringify([
    hostOf(device),
    device.rtsp_port,
    device.rtsp_username,
    device.rtsp_secret_id,
    device.rtsp_pre_roll_seconds,
    device.rtsp_tls_sha256,
  ]);
}

/** The host of the device's address: the only host the ring connects to. */
export function hostOf(device: Pick<DeviceRow, "config_json">): string {
  const { baseUrl } = JSON.parse(device.config_json) as { baseUrl: string };
  return new URL(baseUrl).hostname.replace(/^\[(.*)\]$/, "$1");
}

/** One device's ring and the AudioSpecificConfig of the stream filling it. */
export interface RingAccess {
  ring: RtspRing;
  /** Null until the first connection described the stream. */
  config: Uint8Array | null;
  preRollSeconds: number;
  /** Whether the stream is connected now; the ring can still hold audio when not. */
  connected: boolean;
}

export class RtspManager {
  private readonly feeds = new Map<string, Feed>();
  private readonly stopListeners = new Set<(deviceId: string) => void>();
  private stopped = false;
  private staleTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly options: RtspManagerOptions) {}

  /** Connects every device that has the ring turned on (unless paused). */
  start(): void {
    this.sync();
    this.staleTimer ??= setInterval(() => this.dropStale(), STALE_CHECK_MS);
    this.staleTimer.unref?.();
  }

  /** Zeroes every ring whose newest audio is too old for any clip to match. */
  dropStale(): void {
    for (const feed of this.feeds.values()) feed.dropStale();
  }

  /**
   * Makes the connections match the stored settings and the pause, for one
   * device or all. Closing is synchronous: the ring is zeroed on return.
   */
  sync(deviceId?: string): void {
    if (this.stopped) return;
    const ids = deviceId
      ? [deviceId]
      : [...new Set([...this.feeds.keys(), ...rtspDevices(this.options.db).map((d) => d.id)])];
    const paused = this.options.paused();
    for (const id of ids) {
      const device = getDevice(this.options.db, id);
      const wanted = device !== null && device.rtsp_enabled === 1 && !paused;
      const feed = this.feeds.get(id);
      if (feed && (!wanted || feed.signature !== signature(device as DeviceRow))) {
        feed.stop();
        this.feeds.delete(id);
        this.stoppedFeed(id);
      }
      if (wanted && !this.feeds.has(id)) {
        const fresh = new Feed(device as DeviceRow, this.options);
        this.feeds.set(id, fresh);
        fresh.start();
      }
    }
  }

  status(device: DeviceRow): RtspStatus {
    const feed = this.feeds.get(device.id);
    if (feed) return feed.status();
    const paused = device.rtsp_enabled === 1 && this.options.paused();
    return {
      state: paused ? "paused" : "off",
      bufferedSeconds: 0,
      lastError: null,
      connectedSince: null,
    };
  }

  /** The device's ring while connected or reconnecting. */
  ring(deviceId: string): RtspRing | null {
    return this.feeds.get(deviceId)?.ring ?? null;
  }

  /** The device's ring and its stream's audio configuration, for the slicer. */
  access(deviceId: string): RingAccess | null {
    const feed = this.feeds.get(deviceId);
    return feed
      ? {
          ring: feed.ring,
          config: feed.config,
          preRollSeconds: feed.preRollSeconds,
          connected: feed.status().state === "connected",
        }
      : null;
  }

  /** Calls `listener` with a device id whenever its feed stops and its ring is zeroed. */
  onFeedStopped(listener: (deviceId: string) => void): void {
    this.stopListeners.add(listener);
  }

  /**
   * For how many ms every connection attempt has found the camera stream
   * unavailable (503); null when the last one found anything else.
   */
  unavailableForMs(deviceId: string): number | null {
    return this.feeds.get(deviceId)?.unavailableForMs() ?? null;
  }

  /** Connects now instead of at the next backoff. */
  retry(deviceId: string): void {
    this.feeds.get(deviceId)?.retry();
  }

  /** Tests settings without keeping anything: TLS, Digest, DESCRIBE, SETUP, TEARDOWN. */
  probe(target: RtspTarget): Promise<ProbeResult> {
    return probeRtsp(target, this.options.client);
  }

  /** Closes every connection and zeroes every ring. */
  stop(): void {
    this.stopped = true;
    if (this.staleTimer) clearInterval(this.staleTimer);
    for (const [id, feed] of this.feeds) {
      feed.stop();
      this.stoppedFeed(id);
    }
    this.feeds.clear();
  }

  private stoppedFeed(deviceId: string): void {
    for (const listener of this.stopListeners) listener(deviceId);
  }
}

class Feed {
  readonly signature: string;
  readonly ring: RtspRing;
  readonly preRollSeconds: number;
  /** The stream's AudioSpecificConfig, from the last DESCRIBE. */
  config: Uint8Array | null = null;
  /** On the monotonic clock, as are all durations here. */
  private unavailableSince: number | null = null;
  private attempt = 0;
  private readonly log: Logger;
  private readonly now: () => number;
  private readonly monotonic: () => number;
  private session: RtspSession | null = null;
  private stopped = false;
  private state: RtspState = "connecting";
  private lastError: { code: string; message: string } | null = null;
  private connectedSince: number | null = null;
  private wake: (() => void) | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly device: DeviceRow,
    private readonly options: RtspManagerOptions,
  ) {
    this.signature = signature(device);
    this.preRollSeconds = device.rtsp_pre_roll_seconds ?? RTSP_DEFAULT_PRE_ROLL_SECONDS;
    this.ring = new RtspRing(this.preRollSeconds);
    this.log = options.log.child({ device: device.id });
    this.now = options.now ?? Date.now;
    this.monotonic = options.monotonic ?? (() => performance.now());
  }

  start(): void {
    void this.run();
  }

  status(): RtspStatus {
    return {
      state: this.state,
      bufferedSeconds: Math.round(this.ring.bufferedSeconds() * 10) / 10,
      lastError: this.lastError,
      connectedSince:
        this.connectedSince === null ? null : new Date(this.connectedSince).toISOString(),
    };
  }

  /** Closes the connection and zeroes the ring, now. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.session?.close();
    this.session = null;
    this.ring.clear();
    if (this.timer) clearTimeout(this.timer);
    this.wake?.();
    this.state = "off";
    this.connectedSince = null;
  }

  unavailableForMs(): number | null {
    return this.unavailableSince === null ? null : this.monotonic() - this.unavailableSince;
  }

  retry(): void {
    this.attempt = 0;
    if (this.timer) clearTimeout(this.timer);
    this.wake?.();
  }

  dropStale(): void {
    const newest = this.ring.newestWallMs();
    if (newest === null || this.now() - newest < STALE_MS) return;
    this.ring.clear();
    this.log.info("dropped old pre-wake audio: nothing new has come from the stream");
  }

  private async run(): Promise<void> {
    while (!this.stopped) {
      this.state = "connecting";
      let connectedAt: number | null = null;
      try {
        const session = await RtspSession.connect(
          await this.target(),
          this.options.client,
          this.handlers(),
        );
        if (this.stopped) {
          session.close();
          break;
        }
        this.session = session;
        const config = session.track?.config ?? null;
        // Audio encoded another way cannot share a ring with what came before.
        if (config && this.config && !sameBytes(config, this.config)) this.ring.clear();
        this.config = config;
        await session.setup();
        await session.play();
        if (this.stopped) break;
        connectedAt = this.monotonic();
        this.connectedSince = this.now();
        this.state = "connected";
        this.lastError = null;
        this.unavailableSince = null;
        this.log.info("pre-wake audio connected", { trust: session.trust });
        const reason = await session.ended;
        this.session = null;
        if (this.stopped) break;
        this.fail(reason ?? new RtspError("closed", "The stream closed."));
      } catch (error) {
        this.session?.close();
        this.session = null;
        if (this.stopped) break;
        this.fail(error);
      }
      this.connectedSince = null;
      this.ring.breakRun();
      if (connectedAt !== null && this.monotonic() - connectedAt >= STABLE_MS) {
        this.attempt = 0;
      }
      await this.sleep(this.backoff(this.attempt++));
    }
  }

  private async target(): Promise<RtspTarget> {
    const d = this.device;
    return {
      host: hostOf(d),
      port: d.rtsp_port ?? RTSP_DEFAULT_PORT,
      username: d.rtsp_username ?? "",
      password: await this.options.devices.rtspPassword(d),
      tlsFingerprintSha256: d.rtsp_tls_sha256,
    };
  }

  private handlers() {
    return {
      onUnit: (data: Uint8Array, rtp: number) => {
        if (!this.stopped) this.ring.push(data, rtp, this.now());
      },
      onDiscontinuity: () => this.ring.breakRun(),
      onSenderReport: (rtp: number, wallMs: number) => this.ring.noteSenderReport(rtp, wallMs),
    };
  }

  private fail(error: unknown): void {
    const problem =
      error instanceof RtspError
        ? { code: error.code, message: error.message }
        : describeError(error);
    if (this.lastError?.code !== problem.code) {
      this.log.warn("pre-wake audio connection failed", { code: problem.code });
    }
    this.unavailableSince =
      problem.code === "unavailable" ? (this.unavailableSince ?? this.monotonic()) : null;
    this.lastError = problem;
    this.state = "error";
  }

  private backoff(attempt: number): number {
    const b = this.options.backoff ?? {
      minMs: MIN_BACKOFF_MS,
      maxMs: MAX_BACKOFF_MS,
      userFixMs: USER_FIX_BACKOFF_MS,
    };
    const delay = Math.min(b.maxMs, b.minMs * 2 ** Math.min(attempt, 16));
    return USER_FIX_CODES.has(this.lastError?.code ?? "") ? Math.max(delay, b.userFixMs) : delay;
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.wake = resolve;
      this.timer = setTimeout(resolve, ms);
    });
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}
