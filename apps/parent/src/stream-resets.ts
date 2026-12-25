import type { Database } from "bun:sqlite";
import { type DeviceRow, getDevice, rtspDevices } from "./db/devices.ts";
import { openSessionFor } from "./db/sessions.ts";
import {
  finishNotSwitched,
  finishReset,
  getReset,
  insertReset,
  markOn,
  markOnWritten,
  openResets,
  recentResets,
  recordError,
  recordOnFailure,
  type ResetOutcome,
  type StreamResetRow,
} from "./db/stream-resets.ts";
import { type Devices, describeError } from "./devices.ts";
import type { RtspManager } from "./kiosk/rtsp-manager.ts";
import type { Logger } from "./log.ts";
import type { SourceConnection } from "./source.ts";

// Automatic camera stream resets (ADR 0024): a workaround, off by default
// per device, for a Kiosk Satellite whose camera stream keeps answering 503
// after its camera dropped out. Switching the stream off and on brings it
// back. To be removed once the app recovers by itself.
//
// The rules, in the order they happen:
//
// 1. Only after every connection attempt for UNAVAILABLE_MS answered 503.
//    Any other outcome (connected, unreachable, a wrong password) starts the
//    wait again, so a tablet that is off or updating is left alone. The ring
//    has no connection, and so no wait, while collection is paused.
// 2. The tablet's API must answer, its app must have been running for as
//    long, and it must report the camera and streaming on: an owner's "off"
//    is never touched. Not during a collection session.
// 3. A row naming the tablet is stored before "off" is written. From then on,
//    whatever the tablet answered, that tablet is read, "on" is written and
//    read back, and this is retried until it reports streaming on: after a
//    crash too, and even if the option or the ring is turned off or
//    collection is paused meanwhile. If it never went off (it refused), the
//    reset ends there as "not_switched".
// 4. Then the stream has WATCH_MS to connect. At most one reset an hour;
//    each one in a row that did not help doubles that, up to a day.
//
// Durations are measured on the monotonic clock, kept in memory, so a step of
// the system clock changes nothing. What a restart loses is replaced on the
// safe side: a pending "on" is tried at once, and the wait since an earlier
// reset lasts at least another hour (remainingMs).

const TICK_MS = 5000;
export const UNAVAILABLE_MS = 5 * 60_000;
export const WATCH_MS = 5 * 60_000;
export const MIN_INTERVAL_MS = 60 * 60_000;
export const MAX_INTERVAL_MS = 24 * 60 * 60_000;
/** How long streaming stays off, so the app has closed it before it opens again. */
const OFF_MS = 3000;
/**
 * When it is not known whether "off" arrived, "on" waits for the client's
 * timeout again plus this, so a late "off" does not follow the "on".
 */
const UNSURE_EXTRA_MS = 5000;
/** "On" retries: 5 s, doubling, at most a minute apart. */
const ON_RETRY = { firstMs: 5000, maxMs: 60_000 };
/** Looking again at a tablet that did not answer or was not ready. */
const RECHECK = { firstMs: 60_000, maxMs: 60 * 60_000 };
/**
 * After a failed or refused login, for both: a device counts failed logins per
 * address and then refuses them all, the collector's too. An edit of the
 * device (its password, say) is tried at once.
 */
const LOGIN_RETRY = { firstMs: 15 * 60_000, maxMs: 60 * 60_000 };
const LOGIN_CODES = new Set(["auth_failed", "rate_limited"]);

const backoff = (b: { firstMs: number; maxMs: number }, tries: number) =>
  Math.min(b.firstMs * 2 ** Math.min(tries, 16), b.maxMs);

export interface StreamResetsOptions {
  db: Database;
  devices: Devices;
  rtsp: Pick<RtspManager, "unavailableForMs" | "status" | "retry">;
  log: Logger;
  /** Wall clock, for the times stored and shown. */
  now?: () => number;
  /** A clock that never jumps, for every duration; performance.now by default. */
  monotonic?: () => number;
  offMs?: number;
}

export class StreamResets {
  private readonly db: Database;
  private readonly log: Logger;
  private readonly now: () => number;
  private readonly monotonic: () => number;
  private readonly offMs: number;
  private readonly startedAt: { wall: number; monotonic: number };
  private readonly busy = new Map<string, Promise<void>>();
  private readonly connections = new Map<string, { key: string; connection: SourceConnection }>();
  /** Per device: when to look again, after how many looks and why. */
  private readonly recheck = new Map<string, { at: number; tries: number; reason: string }>();
  // Per reset, on the monotonic clock; unknown (so due) after a restart.
  private readonly begunAt = new Map<string, number>();
  private readonly nextTry = new Map<string, number>();
  private readonly loginFailures = new Map<string, number>();
  private readonly watchUntil = new Map<string, number>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private stopping = false;

  constructor(private readonly options: StreamResetsOptions) {
    this.db = options.db;
    this.log = options.log.child({ component: "stream-resets" });
    this.now = options.now ?? Date.now;
    this.monotonic = options.monotonic ?? (() => performance.now());
    this.offMs = options.offMs ?? OFF_MS;
    this.startedAt = { wall: this.now(), monotonic: this.monotonic() };
  }

  /** Start-up: streaming a crash left off is turned on now, then the loop runs. */
  start(): void {
    for (const r of openResets(this.db)) {
      if (r.state !== "restoring") continue;
      this.log.warn("finishing a camera stream reset left open by the last run", {
        reset_id: r.id,
        device_id: r.device_id,
      });
    }
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    void this.tick();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    clearInterval(this.timer);
    this.timer = undefined;
    await Promise.allSettled(this.busy.values());
  }

  /** The device was edited: what waited on a wrong password is tried now. */
  wake(deviceId: string): void {
    this.recheck.delete(deviceId);
    for (const r of openResets(this.db)) {
      if (r.device_id === deviceId && this.loginFailures.delete(r.id)) this.nextTry.delete(r.id);
    }
  }

  /** One pass over every device; resolves once the work it started is done. */
  async tick(): Promise<void> {
    if (this.stopping) return;
    try {
      const work: Promise<void>[] = [];
      const open = openResets(this.db);
      for (const r of open) {
        if (r.state === "watching") this.watch(r);
        else if ((this.nextTry.get(r.id) ?? 0) <= this.monotonic()) {
          work.push(this.once(r.device_id, () => this.turnOn(r.id)));
        }
      }
      for (const d of rtspDevices(this.db)) {
        if (this.options.rtsp.unavailableForMs(d.id) === null) this.recheck.delete(d.id);
        if (d.rtsp_auto_reset === 1 && !open.some((r) => r.device_id === d.id) && this.due(d)) {
          work.push(this.once(d.id, () => this.reset(d)));
        }
      }
      await Promise.all(work);
    } catch (error) {
      this.log.error("camera stream reset check failed", { error: (error as Error).message });
    }
  }

  /** The device's latest reset, and the earliest time of the next one. */
  latest(deviceId: string): { reset: StreamResetRow; nextAllowedAt: string } | null {
    const reset = recentResets(this.db, deviceId, 1)[0];
    return reset ? { reset, nextAllowedAt: this.iso(this.remainingMs(deviceId)) } : null;
  }

  /** How long until this device may be reset again; 0 or less: now. */
  private remainingMs(deviceId: string): number {
    // A day's wait is reached after five in a row; one more may be unfinished.
    const recent = recentResets(this.db, deviceId, 6);
    const last = recent[0];
    if (!last) return 0;
    let unhelpful = 0;
    for (const r of recent) {
      if (r.state !== "done") continue;
      if (r.outcome !== "not_helped" && r.outcome !== "not_switched") break;
      unhelpful++;
    }
    const wait = Math.min(MIN_INTERVAL_MS * 2 ** unhelpful, MAX_INTERVAL_MS);
    const begun = this.begunAt.get(last.id);
    if (begun !== undefined) return wait - (this.monotonic() - begun);
    // From an earlier run: only the wall clock knows how long ago that was,
    // and it may have been wrong. Count at most all but the last hour of it.
    const before = this.startedAt.wall - Date.parse(last.started_at);
    const counted = Math.min(Math.max(before, 0), wait - MIN_INTERVAL_MS);
    return wait - counted - (this.monotonic() - this.startedAt.monotonic);
  }

  private due(device: DeviceRow): boolean {
    const unavailable = this.options.rtsp.unavailableForMs(device.id);
    if (unavailable === null || unavailable < UNAVAILABLE_MS) return false;
    if (this.monotonic() < (this.recheck.get(device.id)?.at ?? 0)) return false;
    if (openSessionFor(this.db, device.id)) return false;
    return this.remainingMs(device.id) <= 0;
  }

  // One piece of work at a time per device.
  private once(deviceId: string, work: () => Promise<void>): Promise<void> {
    const running = this.busy.get(deviceId);
    if (running) return running;
    const started = work()
      .catch((error) =>
        this.log.error("camera stream reset failed", {
          device_id: deviceId,
          error: (error as Error).message,
        }),
      )
      .finally(() => this.busy.delete(deviceId));
    this.busy.set(deviceId, started);
    return started;
  }

  private async reset(device: DeviceRow): Promise<void> {
    const log = this.log.child({ device_id: device.id });
    const target = JSON.stringify({
      source: device.source,
      config: JSON.parse(device.config_json),
    });
    let connection: SourceConnection;
    try {
      connection = await this.connect(device, target);
      const state = await connection.cameraStream();
      const problem =
        state.enabled !== true
          ? "camera streaming is not on in its settings"
          : state.cameraEnabled === false
            ? "its camera is off in its settings"
            : state.appUptimeSeconds !== null && state.appUptimeSeconds * 1000 < UNAVAILABLE_MS
              ? "its app started a moment ago"
              : null;
      if (problem !== null) return this.lookAgain(device.id, problem, RECHECK);
    } catch (error) {
      const { code, message } = describeError(error);
      return this.lookAgain(device.id, message, LOGIN_CODES.has(code) ? LOGIN_RETRY : RECHECK);
    }
    this.recheck.delete(device.id);

    // While the tablet was asked, the stream may have come back, or the owner
    // may have edited the device, paused or started a session: look again,
    // with nothing awaited before the row is stored.
    const current = getDevice(this.db, device.id);
    if (this.stopping || current?.rtsp_auto_reset !== 1 || !this.due(current)) return;
    if (current.config_json !== device.config_json || current.source !== device.source) return;
    const unavailable = this.options.rtsp.unavailableForMs(device.id) ?? 0;
    const id = Bun.randomUUIDv7();
    insertReset(this.db, {
      id,
      deviceId: device.id,
      targetJson: target,
      unavailableSince: this.iso(-unavailable),
      at: this.iso(),
    });
    this.begunAt.set(id, this.monotonic());
    log.warn("resetting the camera stream: it has answered 503 for a while", {
      reset_id: id,
      unavailable_s: Math.round(unavailable / 1000),
    });
    try {
      const answer = await connection.setCameraStream(false);
      if (answer.rejected.length > 0) {
        const reason = Object.values(answer.errors).join(", ") || "no reason given";
        recordError(this.db, id, `The device refused to switch camera streaming off: ${reason}.`);
        log.warn("the device refused to switch camera streaming off", { reset_id: id, reason });
      } else {
        log.info("turned camera streaming off", { reset_id: id });
        await Bun.sleep(this.offMs);
      }
    } catch (error) {
      // Whether it arrived is not known: "on" waits until it no longer can.
      const wait = this.options.devices.connectOptions.timeoutMs + UNSURE_EXTRA_MS;
      this.nextTry.set(id, this.monotonic() + wait);
      const message = describeError(error).message;
      recordError(this.db, id, message);
      log.warn("could not confirm turning camera streaming off", {
        reset_id: id,
        error: message,
        checking_in_s: wait / 1000,
      });
      return;
    }
    await this.turnOn(id);
  }

  // Not resetting now: look again later, each time later still, and log only
  // when the reason is new.
  private lookAgain(deviceId: string, reason: string, every: typeof RECHECK): void {
    const last = this.recheck.get(deviceId);
    const tries = last?.reason === reason ? last.tries + 1 : 0;
    const wait = backoff(every, tries);
    this.recheck.set(deviceId, { at: this.monotonic() + wait, tries, reason });
    this.log[tries === 0 ? "info" : "debug"]("not resetting the camera stream now", {
      device_id: deviceId,
      reason,
      next_look_in_s: wait / 1000,
    });
  }

  /** Turns streaming on, on the tablet that was switched off, unless it reports it on. */
  private async turnOn(id: string): Promise<void> {
    const r = getReset(this.db, id);
    if (r?.state !== "restoring") return;
    const log = this.log.child({ reset_id: id, device_id: r.device_id });
    try {
      const device = getDevice(this.db, r.device_id);
      if (!device) throw new Error("The device was removed.");
      const connection = await this.connect(device, r.target_json);
      let written = r.on_written === 1;
      if ((await connection.cameraStream()).enabled !== true) {
        markOnWritten(this.db, id);
        written = true;
        const answer = await connection.setCameraStream(true);
        if (answer.rejected.length > 0) {
          throw new Error(
            `The device refused to turn camera streaming on: ${Object.values(answer.errors).join(", ") || "no reason given"}.`,
          );
        }
        log.info("turned camera streaming on");
        if ((await connection.cameraStream()).enabled !== true) {
          throw new Error("The device still reports camera streaming off.");
        }
      }
      this.nextTry.delete(id);
      this.loginFailures.delete(id);
      if (!written) {
        finishNotSwitched(this.db, id, this.iso());
        log.warn("the camera stream was not reset: the device never switched it off");
        return;
      }
      this.watchUntil.set(id, this.monotonic() + WATCH_MS);
      markOn(this.db, id, this.iso());
      log.info("camera streaming is confirmed on; waiting for the stream");
      this.options.rtsp.retry(r.device_id);
    } catch (error) {
      const { code, message } = describeError(error);
      const attempts = r.on_attempts + 1;
      let wait = backoff(ON_RETRY, r.on_attempts);
      if (LOGIN_CODES.has(code)) {
        const failures = this.loginFailures.get(id) ?? 0;
        this.loginFailures.set(id, failures + 1);
        wait = backoff(LOGIN_RETRY, failures);
      } else this.loginFailures.delete(id);
      recordOnFailure(this.db, id, message);
      this.nextTry.set(id, this.monotonic() + wait);
      log[attempts === 1 || attempts % 10 === 0 ? "warn" : "debug"](
        "camera streaming may still be off on the device; trying again",
        { error: message, attempts, retry_in_s: wait / 1000 },
      );
    }
  }

  private watch(r: StreamResetRow): void {
    const until = this.watchUntil.get(r.id) ?? this.monotonic() + WATCH_MS;
    this.watchUntil.set(r.id, until);
    const device = getDevice(this.db, r.device_id);
    const state = device ? this.options.rtsp.status(device).state : "off";
    let outcome: ResetOutcome;
    if (state === "connected") outcome = "worked";
    else if (this.monotonic() < until) return;
    // 503 again says it did not help; anything else says nothing about it.
    else {
      outcome = this.options.rtsp.unavailableForMs(r.device_id) === null ? "unknown" : "not_helped";
    }
    finishReset(this.db, r.id, outcome, this.iso());
    this.watchUntil.delete(r.id);
    this.log[outcome === "worked" ? "info" : "warn"]("camera stream reset finished", {
      reset_id: r.id,
      device_id: r.device_id,
      outcome,
      next_allowed_at: this.latest(r.device_id)?.nextAllowedAt,
    });
  }

  // One cached connection, and so one login, per device, rebuilt when the
  // tablet or its password is another.
  private async connect(device: DeviceRow, targetJson: string): Promise<SourceConnection> {
    const key = `${targetJson}|${device.secret_id}`;
    const cached = this.connections.get(device.id);
    if (cached?.key === key) return cached.connection;
    const target = JSON.parse(targetJson) as { source: string; config: unknown };
    const connection = this.options.devices.connect(
      target.source,
      target.config,
      await this.options.devices.password(device),
    );
    this.connections.set(device.id, { key, connection });
    return connection;
  }

  private iso(aheadMs = 0): string {
    return new Date(this.now() + aheadMs).toISOString();
  }
}
