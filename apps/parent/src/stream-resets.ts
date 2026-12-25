import type { Database } from "bun:sqlite";
import { type DeviceRow, getDevice, rtspDevices } from "./db/devices.ts";
import { openSessionFor } from "./db/sessions.ts";
import {
  extendWatch,
  finishReset,
  getReset,
  insertReset,
  markOn,
  openResets,
  recentResets,
  recordOnFailure,
  type ResetOutcome,
  type StreamResetRow,
  setNextTry,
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
// 3. A row is stored before "off" is written. From then on, whatever the
//    tablet answered, "on" is written and read back, and retried until the
//    tablet reports it: after a crash too, and even if the option or the
//    ring is turned off or collection is paused meanwhile.
// 4. Then the stream has WATCH_MS to connect. At most one reset an hour;
//    each one in a row that did not help doubles that, up to a day.

const TICK_MS = 5000;
export const UNAVAILABLE_MS = 5 * 60_000;
export const WATCH_MS = 5 * 60_000;
export const MIN_INTERVAL_MS = 60 * 60_000;
export const MAX_INTERVAL_MS = 24 * 60 * 60_000;
/** How long streaming stays off, so the app has closed it before it opens again. */
const OFF_MS = 3000;
/**
 * The wait before "on" when it is not known whether "off" arrived: longer
 * than the client's timeout, so a late "off" does not follow the "on".
 */
const UNSURE_MS = 15_000;
/** "On" retries: 5 s, doubling, at most a minute apart. */
const RETRY_FIRST_MS = 5000;
const RETRY_MAX_MS = 60_000;
/** After a tablet that did not answer or was not ready, look again this much later. */
const RECHECK_MS = 60_000;

export interface StreamResetsOptions {
  db: Database;
  devices: Devices;
  rtsp: Pick<RtspManager, "unavailableSince" | "status" | "retry">;
  log: Logger;
  now?: () => number;
  offMs?: number;
}

export class StreamResets {
  private readonly db: Database;
  private readonly log: Logger;
  private readonly now: () => number;
  private readonly offMs: number;
  private readonly busy = new Map<string, Promise<void>>();
  private readonly recheckAt = new Map<string, number>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private stopping = false;

  constructor(private readonly options: StreamResetsOptions) {
    this.db = options.db;
    this.log = options.log.child({ component: "stream-resets" });
    this.now = options.now ?? Date.now;
    this.offMs = options.offMs ?? OFF_MS;
  }

  /** Start-up: streaming a crash left off is turned on now, then the loop runs. */
  start(): void {
    for (const r of openResets(this.db)) {
      if (r.state === "restoring") {
        setNextTry(this.db, r.id, this.iso());
        this.log.warn("finishing a camera stream reset left open by the last run", {
          reset_id: r.id,
          device_id: r.device_id,
        });
      } else {
        extendWatch(this.db, r.id, this.iso(WATCH_MS));
      }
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

  /** One pass over every device; resolves once the work it started is done. */
  async tick(): Promise<void> {
    if (this.stopping) return;
    try {
      const now = this.now();
      const work: Promise<void>[] = [];
      const open = openResets(this.db);
      for (const r of open) {
        if (r.state === "watching") this.watch(r);
        else if (r.next_try_at === null || Date.parse(r.next_try_at) <= now) {
          work.push(this.once(r.device_id, () => this.turnOn(r.id)));
        }
      }
      for (const d of rtspDevices(this.db)) {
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
    // A day's wait is reached after six in a row, so seven rows are enough.
    const recent = recentResets(this.db, deviceId, 7);
    const reset = recent[0];
    if (!reset) return null;
    let unhelpful = 0;
    for (const r of recent) {
      if (r.state !== "done") continue;
      if (r.outcome !== "not_helped") break;
      unhelpful++;
    }
    const wait = Math.min(MIN_INTERVAL_MS * 2 ** unhelpful, MAX_INTERVAL_MS);
    return {
      reset,
      nextAllowedAt: new Date(Date.parse(reset.started_at) + wait).toISOString(),
    };
  }

  private due(device: DeviceRow): boolean {
    const now = this.now();
    const since = this.options.rtsp.unavailableSince(device.id);
    if (since === null || now - since < UNAVAILABLE_MS) return false;
    if (now < (this.recheckAt.get(device.id) ?? 0)) return false;
    if (openSessionFor(this.db, device.id)) return false;
    const last = this.latest(device.id);
    return last === null || Date.parse(last.nextAllowedAt) <= now;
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
    let connection: SourceConnection | null = null;
    let problem: string | null;
    try {
      connection = await this.connect(device);
      const state = await connection.cameraStream();
      problem =
        state.enabled !== true
          ? "camera streaming is not on in its settings"
          : state.cameraEnabled === false
            ? "its camera is off in its settings"
            : state.appUptimeSeconds !== null && state.appUptimeSeconds * 1000 < UNAVAILABLE_MS
              ? "its app started a moment ago"
              : null;
    } catch (error) {
      problem = describeError(error).message;
    }
    if (connection === null || problem !== null) {
      this.recheckAt.set(device.id, this.now() + RECHECK_MS);
      log.info("not resetting the camera stream now", { reason: problem });
      return;
    }

    // While the tablet was asked, the stream may have come back, or the owner
    // may have changed the option, paused or started a session: look again,
    // with nothing awaited before the row is stored.
    const current = getDevice(this.db, device.id);
    if (this.stopping || current?.rtsp_auto_reset !== 1 || !this.due(current)) return;
    const since = this.options.rtsp.unavailableSince(device.id) as number;
    const id = Bun.randomUUIDv7();
    insertReset(this.db, {
      id,
      deviceId: device.id,
      unavailableSince: new Date(since).toISOString(),
      at: this.iso(),
      nextTryAt: this.iso(UNSURE_MS),
    });
    log.warn("resetting the camera stream: it has answered 503 for a while", {
      reset_id: id,
      unavailable_s: Math.round((this.now() - since) / 1000),
    });
    try {
      const answer = await connection.setCameraStream(false);
      log.info("turned camera streaming off", {
        reset_id: id,
        outcome: answer.rejected.length > 0 ? "refused" : "ok",
      });
    } catch (error) {
      // Whether it arrived is not known; the loop turns it on in UNSURE_MS.
      log.warn("could not confirm turning camera streaming off", {
        reset_id: id,
        error: describeError(error).message,
      });
      return;
    }
    await Bun.sleep(this.offMs);
    await this.turnOn(id);
  }

  /** Turns streaming on unless the tablet reports it on, and reads it back. */
  private async turnOn(id: string): Promise<void> {
    const r = getReset(this.db, id);
    if (r?.state !== "restoring") return;
    const log = this.log.child({ reset_id: id, device_id: r.device_id });
    try {
      const device = getDevice(this.db, r.device_id);
      if (!device) throw new Error("The device was removed.");
      const connection = await this.connect(device);
      if ((await connection.cameraStream()).enabled !== true) {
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
      markOn(this.db, id, this.iso(), this.iso(WATCH_MS));
      log.info("camera streaming is confirmed on; waiting for the stream");
      this.options.rtsp.retry(r.device_id);
    } catch (error) {
      const attempts = r.on_attempts + 1;
      const wait = Math.min(RETRY_FIRST_MS * 2 ** Math.min(attempts - 1, 10), RETRY_MAX_MS);
      const message = describeError(error).message;
      recordOnFailure(this.db, id, { error: message, nextTryAt: this.iso(wait) });
      log[attempts === 1 || attempts % 10 === 0 ? "warn" : "debug"](
        "camera streaming may still be off on the device; trying again",
        { error: message, attempts, retry_in_s: wait / 1000 },
      );
    }
  }

  private watch(r: StreamResetRow): void {
    const device = getDevice(this.db, r.device_id);
    const state = device ? this.options.rtsp.status(device).state : "off";
    let outcome: ResetOutcome;
    if (state === "connected") outcome = "worked";
    else if (r.watch_until !== null && Date.parse(r.watch_until) > this.now()) return;
    // 503 again says it did not help; anything else says nothing about it.
    else outcome = this.options.rtsp.unavailableSince(r.device_id) ? "not_helped" : "unknown";
    finishReset(this.db, r.id, outcome, this.iso());
    this.log[outcome === "worked" ? "info" : "warn"]("camera stream reset finished", {
      reset_id: r.id,
      device_id: r.device_id,
      outcome,
      next_allowed_at: this.latest(r.device_id)?.nextAllowedAt,
    });
  }

  private async connect(device: DeviceRow): Promise<SourceConnection> {
    return this.options.devices.connect(
      device.source,
      JSON.parse(device.config_json),
      await this.options.devices.password(device),
    );
  }

  private iso(aheadMs = 0): string {
    return new Date(this.now() + aheadMs).toISOString();
  }
}
