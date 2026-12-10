import type { Database } from "bun:sqlite";
import type { BlobStore } from "./blobs.ts";
import { longestFullScaleRun } from "./clipping.ts";
import { type ClipRow, getClipRow, insertClip } from "./db/clips.ts";
import { insidePause, openPause } from "./db/collection.ts";
import { getDevice } from "./db/devices.ts";
import { sessionAt } from "./db/sessions.ts";
import {
  AacDecodeError,
  checkAudioConfig,
  DECODER_WARMUP_SAMPLES,
  decodeAdts,
} from "./kiosk/aac-decode.ts";
import { alignClip } from "./kiosk/align.ts";
import type { RingAccess } from "./kiosk/rtsp-manager.ts";
import { type RingSnapshot, toAdts } from "./kiosk/rtsp-ring.ts";
import type { Logger } from "./log.ts";
import { readWav } from "./wav.ts";

// The pre-wake slicer, parent side (ADR 0022): when a fired clip is stored
// on a device with the ring on, find the wake words the device missed in
// the seconds before it, and store each as a clip of its own.
//
// 1. Once the ring has the whole fired clip, snapshot the contiguous run
//    that holds it, decode it (aac-decode.ts) and find the fired clip in it
//    by cross-correlation (align.ts). No match means no slices: the clocks
//    are never trusted instead.
// 2. The trigger is the end of the fired clip. The search covers the run up
//    to 1.5 s before it (the fired wake word itself is excluded, but a
//    quick retry earlier in its 3 s is not), starting 1 s after any earlier
//    fired clip on the device (so two fires never search the same audio),
//    and masking 3 s before to 1 s after every other clip already stored
//    for the device (the poll that stored this one included).
// 3. A job holding that audio waits in memory for a worker that offers the
//    `prewake_slicer` capability (protocol 4). It leases the job for two
//    minutes, downloads the audio as a WAV, and sends back only offsets:
//    where each slice starts and ends and what it heard there.
// 4. The parent cuts each slice from its own copy, drops one recorded
//    during a collection pause, and stores it as a `pre_wake_miss` clip
//    derived from the fired clip (audio_origin `rtsp_aac_32k`). Judging
//    then treats it like any other clip.
//
// The audio exists only here, in RAM: never in the database, the blob
// store (until a slice becomes a clip) or a log. A job's samples are zeroed
// and dropped when its slices are stored, when it is 15 minutes old, when
// collection is paused, when the device's ring stops (turned off, removed,
// settings changed) and when Wakewright stops. At most MAX_PENDING jobs are
// held; a new one pushes out the oldest.

const RATE = 16_000;
const PER_MS = RATE / 1000;
export const PREWAKE_LEASE_MS = 2 * 60_000;
export const PREWAKE_TTL_MS = 15 * 60_000;
export const MAX_PENDING = 10;
/** Audio before the trigger that is never searched: the fired wake word. */
export const TRIGGER_GUARD_MS = 1500;
/** Around every earlier clip: masked from 3 s before to 1 s after. */
export const MASK_BEFORE_MS = 3000;
export const MASK_AFTER_MS = 1000;
/** The search starts this long after an earlier fired clip. */
export const AFTER_FIRED_MS = 1000;
export const MIN_SLICE_MS = 1000;
export const MAX_SLICE_MS = 3100;
/** How long after the fire to wait for the ring to hold all of it. */
const SETTLE_MS = 2500;
const MAX_SETTLE_WAIT_MS = 10_000;
/** Extra audio either side of what the search needs, for clock error. */
const SLACK_MS = 6000;
const SWEEP_MS = 30_000;

export type Match = "exact" | "fuzzy";

/** A slice job as the worker sees it (protocol 4). Times are ms from the WAV's start. */
export interface SliceJob {
  id: string;
  wakeWord: string;
  durationMs: number;
  /** The fired wake word's end; the WAV stops TRIGGER_GUARD_MS before it. */
  triggerMs: number;
  /** Audio not to search, sorted and disjoint. */
  masks: { startMs: number; endMs: number }[];
  /** Whether near spellings may be carved too (tagged `fuzzy`). */
  fuzzy: boolean;
  leaseExpiresAt: string;
}

export interface SliceOffsets {
  startMs: number;
  endMs: number;
  wordEndMs: number;
  match: Match;
  heard: string;
  gainDb: number;
  vadThreshold: number;
}

export interface SliceResults {
  slicerVersion: string;
  slices: SliceOffsets[];
}

export type SubmitOutcome =
  { ok: true; stored: number; skipped: number } | { ok: false; reason: "stale" };

/** What happened to a fired clip, for logs and tests. */
export type PrewakeStatus =
  | "queued"
  | "no_ring"
  | "paused"
  | "no_audio"
  | "decode_failed"
  | "alignment_failed"
  | "nothing_to_search";

interface Alignment {
  correlation: number;
  peakRatio: number;
  fullSearch: boolean;
}

interface Pending {
  id: string;
  deviceId: string;
  fired: ClipRow;
  /** 16 kHz mono PCM16 from the WAV's start to TRIGGER_GUARD_MS before the trigger. */
  pcm: Int16Array;
  triggerMs: number;
  masks: { startMs: number; endMs: number }[];
  alignment: Alignment;
  createdAt: number;
  lease: { workerId: string; expiresAt: number } | null;
  submitting: boolean;
}

export interface PrewakeOptions {
  db: Database;
  blobs: BlobStore;
  /** The device's ring, from the RTSP manager. */
  rings: { access(deviceId: string): RingAccess | null };
  log: Logger;
  now?: () => number;
  /** Whether near spellings are carved too. */
  fuzzy?: boolean;
  /** Clips were stored (judging wakes waiting workers). */
  onStored?: () => void;
  /** A job was queued (waiting claims look again). */
  onQueued?: () => void;
  /** Wait for the ring to settle after a fire; tests pass false. */
  settle?: boolean;
}

export class Prewake {
  private readonly db: Database;
  private readonly blobs: BlobStore;
  private readonly rings: PrewakeOptions["rings"];
  private readonly log: Logger;
  private readonly now: () => number;
  private readonly fuzzy: boolean;
  private readonly onStored: () => void;
  private readonly onQueued: () => void;
  private readonly settle: boolean;
  private readonly pending = new Map<string, Pending>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private readonly sweeper: ReturnType<typeof setInterval>;
  private stopped = false;

  constructor(options: PrewakeOptions) {
    this.db = options.db;
    this.blobs = options.blobs;
    this.rings = options.rings;
    this.log = options.log.child({ component: "prewake" });
    this.now = options.now ?? Date.now;
    this.fuzzy = options.fuzzy ?? false;
    this.onStored = options.onStored ?? (() => {});
    this.onQueued = options.onQueued ?? (() => {});
    this.settle = options.settle ?? true;
    this.sweeper = setInterval(() => this.sweep(), SWEEP_MS);
    this.sweeper.unref?.();
  }

  /** Jobs held in memory now. */
  get size(): number {
    return this.pending.size;
  }

  /**
   * Fired clips one poll stored, oldest first: each is looked at once the
   * ring holds all of it. Devices without the ring are skipped at once.
   */
  handleFired(clips: readonly ClipRow[]): void {
    for (const clip of clips) {
      if (this.stopped || !this.rings.access(clip.device_id)) continue;
      const wait = this.settle
        ? Math.min(
            MAX_SETTLE_WAIT_MS,
            Math.max(0, Date.parse(clip.captured_at) + SETTLE_MS - this.now()),
          )
        : 0;
      const timer = setTimeout(() => {
        this.timers.delete(timer);
        this.process(clip).catch((error: unknown) =>
          this.log.error("pre-wake slicing failed", {
            clip: clip.id,
            error: (error as Error).message,
          }),
        );
      }, wait);
      this.timers.add(timer);
    }
  }

  /** Snapshots, decodes and aligns the ring for one fired clip, and queues a job. */
  async process(fired: ClipRow): Promise<PrewakeStatus> {
    const log = this.log.child({ device_id: fired.device_id, clip: fired.id });
    if (this.stopped || openPause(this.db)) return "paused";
    const access = this.rings.access(fired.device_id);
    const device = getDevice(this.db, fired.device_id);
    if (!access?.config || !device || device.rtsp_enabled !== 1) return "no_ring";

    const firedAt = Date.parse(fired.captured_at);
    const clipPcm = await this.clipPcm(fired);
    if (!clipPcm) return "no_audio";
    const clipMs = Math.round(clipPcm.length / PER_MS);
    const snapshot = pickRun(access, firedAt - clipMs / 2, clipMs);
    if (!snapshot) {
      log.info("pre-wake alignment_failed: the ring holds no audio of the fired clip");
      return "alignment_failed";
    }

    let run: Int16Array;
    try {
      checkAudioConfig(access.config);
      const adts = toAdts(snapshot.units, access.config);
      try {
        run = decodeAdts(adts).pcm;
      } finally {
        adts.fill(0);
      }
    } catch (error) {
      if (!(error instanceof AacDecodeError)) throw error;
      log.warn("pre-wake audio could not be decoded", { code: error.code });
      return "decode_failed";
    } finally {
      for (const unit of snapshot.units) unit.fill(0);
    }

    try {
      // Decoded sample 0 is the run's sample DECODER_WARMUP_SAMPLES.
      const startMs =
        (snapshot.deviceStartWallMs ?? snapshot.startWallMs) + DECODER_WARMUP_SAMPLES / PER_MS;
      const predicted = (firedAt - clipMs - startMs) * PER_MS;
      const aligned = alignClip(clipPcm, run, { predictedOffset: predicted });
      clipPcm.fill(0);
      const alignment = {
        correlation: round(aligned.correlation, 4),
        peakRatio: round(Math.min(aligned.peakRatio, 1e6), 3),
        fullSearch: aligned.fullSearch,
      };
      if (!aligned.ok) {
        log.info("pre-wake alignment_failed", { reason: aligned.reason, ...alignment });
        return "alignment_failed";
      }
      // The WAV starts where whole milliseconds before the trigger begin, so
      // every time the worker and the parent exchange is an exact sample.
      const trigger = aligned.offset + clipPcm.length;
      const first = trigger % PER_MS;
      const triggerMs = (trigger - first) / PER_MS;
      const durationMs = triggerMs - TRIGGER_GUARD_MS;
      if (durationMs < MIN_SLICE_MS) return "nothing_to_search";
      const masks = this.masks(fired, triggerMs, durationMs);
      const open = durationMs - masks.reduce((n, m) => n + m.endMs - m.startMs, 0);
      if (open < MIN_SLICE_MS) return "nothing_to_search";

      const job: Pending = {
        id: Bun.randomUUIDv7(),
        deviceId: fired.device_id,
        fired,
        pcm: run.slice(first, first + durationMs * PER_MS),
        triggerMs,
        masks,
        alignment,
        createdAt: this.now(),
        lease: null,
        submitting: false,
      };
      if (this.stopped || openPause(this.db) || !this.rings.access(fired.device_id)) {
        job.pcm.fill(0);
        return "paused";
      }
      while (this.pending.size >= MAX_PENDING) {
        const oldest = [...this.pending.values()].sort((a, b) => a.createdAt - b.createdAt)[0];
        if (!oldest) break;
        this.drop(oldest, "the queue is full");
      }
      this.pending.set(job.id, job);
      log.info("pre-wake audio queued for slicing", {
        job: job.id,
        seconds: durationMs / 1000,
        masks: masks.length,
        ...alignment,
      });
      this.onQueued();
      return "queued";
    } finally {
      run.fill(0);
      clipPcm.fill(0);
    }
  }

  /** Leases up to `max` jobs, oldest first, to a worker. */
  take(workerId: string, max: number): SliceJob[] {
    this.sweep();
    if (this.pending.size === 0 || max < 1) return [];
    const now = this.now();
    const out: SliceJob[] = [];
    const jobs = [...this.pending.values()].sort((a, b) => a.createdAt - b.createdAt);
    for (const job of jobs) {
      if (out.length >= max) break;
      if (job.submitting || (job.lease && job.lease.expiresAt > now)) continue;
      job.lease = { workerId, expiresAt: now + PREWAKE_LEASE_MS };
      out.push({
        id: job.id,
        wakeWord: job.fired.wake_word,
        durationMs: job.pcm.length / PER_MS,
        triggerMs: job.triggerMs,
        masks: job.masks.map((m) => ({ ...m })),
        fuzzy: this.fuzzy,
        leaseExpiresAt: new Date(job.lease.expiresAt).toISOString(),
      });
    }
    return out;
  }

  /** The job's audio as a WAV, for the worker holding its lease; null otherwise. */
  audio(workerId: string, jobId: string): Uint8Array | null {
    const job = this.leased(workerId, jobId);
    return job ? encodeWav(job.pcm) : null;
  }

  /**
   * Stores the slices a worker found and drops the job. Slices that do not
   * fit the job (outside the searched audio, too short or long, overlapping
   * a mask or each other) or that fall inside a collection pause are skipped.
   */
  async submit(workerId: string, jobId: string, results: SliceResults): Promise<SubmitOutcome> {
    const job = this.leased(workerId, jobId);
    if (!job || job.submitting) return { ok: false, reason: "stale" };
    job.submitting = true;
    const log = this.log.child({ device_id: job.deviceId, clip: job.fired.id, job: job.id });
    let stored = 0;
    let skipped = 0;
    try {
      const fit = this.fitting(job, results.slices);
      skipped = results.slices.length - fit.length;
      for (const slice of fit) {
        if (!this.pending.has(job.id) || openPause(this.db)) break;
        if (await this.store(job, slice, results.slicerVersion)) stored++;
        else skipped++;
      }
    } finally {
      this.drop(job, null);
    }
    log.info("pre-wake slicing done", { slices: results.slices.length, stored, skipped });
    if (stored > 0) this.onStored();
    return { ok: true, stored, skipped };
  }

  /** Drops every job for a device (its ring stopped). */
  dropDevice(deviceId: string): void {
    for (const job of [...this.pending.values()]) {
      if (job.deviceId === deviceId) this.drop(job, "the ring stopped");
    }
  }

  /** Drops every job (collection paused). */
  dropAll(reason: string): void {
    for (const job of [...this.pending.values()]) this.drop(job, reason);
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.sweeper);
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.dropAll("Wakewright is stopping");
  }

  // -- internals --------------------------------------------------------------

  private leased(workerId: string, jobId: string): Pending | null {
    this.sweep();
    const job = this.pending.get(jobId);
    if (!job?.lease || job.lease.workerId !== workerId || job.lease.expiresAt <= this.now()) {
      return null;
    }
    return job;
  }

  private sweep(): void {
    if (this.pending.size === 0) return;
    if (openPause(this.db)) {
      this.dropAll("collection is paused");
      return;
    }
    const now = this.now();
    for (const job of [...this.pending.values()]) {
      if (!job.submitting && now - job.createdAt >= PREWAKE_TTL_MS) {
        this.drop(job, "no worker sliced it in time");
      }
    }
  }

  private drop(job: Pending, reason: string | null): void {
    job.pcm.fill(0);
    job.pcm = new Int16Array(0);
    this.pending.delete(job.id);
    if (reason) {
      this.log.info("pre-wake audio dropped", { job: job.id, device_id: job.deviceId, reason });
    }
  }

  private async clipPcm(clip: ClipRow): Promise<Int16Array | null> {
    try {
      const bytes = new Uint8Array(await this.blobs.file(clip.audio_sha256).arrayBuffer());
      const wav = readWav(bytes);
      const pcm = new Int16Array(wav.dataBytes >> 1);
      const view = new DataView(bytes.buffer, bytes.byteOffset + wav.dataOffset, wav.dataBytes);
      for (let i = 0; i < pcm.length; i++) pcm[i] = view.getInt16(i * 2, true);
      bytes.fill(0);
      return pcm.length > 0 ? pcm : null;
    } catch {
      return null;
    }
  }

  // The audio not to search, in ms from the WAV's start, merged and sorted.
  private masks(fired: ClipRow, triggerMs: number, durationMs: number) {
    const firedAt = Date.parse(fired.captured_at);
    const since = new Date(firedAt - triggerMs - MASK_AFTER_MS - AFTER_FIRED_MS).toISOString();
    const others = this.db
      .query<{ captured_at: string; capture_reason: string }, [string, string, string, string]>(
        `SELECT captured_at, capture_reason FROM clips INDEXED BY clips_device_time
         WHERE device_id = ? AND captured_at >= ? AND captured_at <= ? AND id <> ?`,
      )
      .all(fired.device_id, since, fired.captured_at, fired.id);
    const raw: [number, number][] = [];
    for (const o of others) {
      const at = triggerMs + (Date.parse(o.captured_at) - firedAt);
      raw.push([at - MASK_BEFORE_MS, at + MASK_AFTER_MS]);
      if (o.capture_reason === "fired") raw.push([0, at + AFTER_FIRED_MS]);
    }
    const masks: { startMs: number; endMs: number }[] = [];
    for (const [a, b] of raw
      .map(([a, b]) => [Math.max(0, a), Math.min(durationMs, b)] as [number, number])
      .filter(([a, b]) => b > a)
      .sort((x, y) => x[0] - y[0])) {
      const last = masks.at(-1);
      if (last && a <= last.endMs) last.endMs = Math.max(last.endMs, b);
      else masks.push({ startMs: a, endMs: b });
    }
    return masks;
  }

  // The slices that fit the job, sorted and without overlaps.
  private fitting(job: Pending, slices: readonly SliceOffsets[]): SliceOffsets[] {
    const durationMs = job.pcm.length / PER_MS;
    const out: SliceOffsets[] = [];
    for (const s of [...slices].sort((a, b) => a.startMs - b.startMs)) {
      const length = s.endMs - s.startMs;
      if (s.startMs < 0 || s.endMs > durationMs) continue;
      if (length < MIN_SLICE_MS || length > MAX_SLICE_MS) continue;
      if (s.wordEndMs <= s.startMs || s.wordEndMs > s.endMs) continue;
      if (s.match === "fuzzy" && !this.fuzzy) continue;
      if (job.masks.some((m) => s.startMs < m.endMs && m.startMs < s.endMs)) continue;
      const last = out.at(-1);
      if (last && s.startMs < last.endMs) continue;
      out.push(s);
    }
    return out;
  }

  private async store(job: Pending, slice: SliceOffsets, slicerVersion: string): Promise<boolean> {
    const fired = getClipRow(this.db, job.fired.id) ?? job.fired;
    const firedAt = Date.parse(fired.captured_at);
    const fromTrigger = (ms: number) => ms - job.triggerMs;
    const capturedAt = new Date(firedAt + fromTrigger(slice.wordEndMs)).toISOString();
    const startAt = new Date(firedAt + fromTrigger(slice.startMs)).toISOString();
    const endAt = new Date(firedAt + fromTrigger(slice.endMs)).toISOString();
    if ([startAt, capturedAt, endAt].some((at) => insidePause(this.db, at))) return false;
    const samples = job.pcm.slice(slice.startMs * PER_MS, slice.endMs * PER_MS);
    const wav = encodeWav(samples);
    try {
      const level = levels(samples);
      const blob = await this.blobs.put(wav);
      const derivation = {
        kind: "pre_wake_miss",
        slicerVersion,
        match: slice.match,
        heard: slice.heard.slice(0, 200),
        gainDb: slice.gainDb,
        vadThreshold: slice.vadThreshold,
        alignmentCorr: job.alignment.correlation,
        alignmentPeakRatio: job.alignment.peakRatio,
        alignmentFullSearch: job.alignment.fullSearch,
        offsetMs: fromTrigger(slice.startMs),
        endMs: fromTrigger(slice.endMs),
        wordEndMs: fromTrigger(slice.wordEndMs),
      };
      return insertClip(
        this.db,
        {
          id: Bun.randomUUIDv7(),
          device_id: fired.device_id,
          source_ref: `prewake:${fired.source_ref}:${fromTrigger(slice.wordEndMs)}`,
          audio_sha256: blob.sha256,
          captured_at: capturedAt,
          ingested_at: new Date(this.now()).toISOString(),
          capture_reason: "pre_wake_miss",
          wake_word: fired.wake_word,
          engine: fired.engine,
          score: null,
          threshold: fired.threshold,
          peak_db: level.peakDb,
          rms_db: level.rmsDb,
          clipped_samples: level.fullScale,
          clipped_longest_run: longestFullScaleRun(wav, readWav(wav)),
          duration_ms: slice.endMs - slice.startMs,
          sensitivity_json: fired.sensitivity_json,
          source_meta_json: "{}",
          collection_session_id: sessionAt(this.db, fired.device_id, capturedAt)?.id ?? null,
          parent_clip_id: fired.id,
          audio_origin: "rtsp_aac_32k",
          derivation_json: JSON.stringify(derivation),
        },
        { size: blob.size, mediaType: "audio/wav" },
      );
    } finally {
      samples.fill(0);
      wav.fill(0);
    }
  }
}

// The contiguous run that holds the fired clip (centred at `aroundMs` on
// the parent's clock, which may be off), or the newest run when no run
// holds that moment, with room either side for the search.
function pickRun(access: RingAccess, aroundMs: number, clipMs: number): RingSnapshot | null {
  const before = access.preRollSeconds * 1000 + clipMs + SLACK_MS;
  const near = access.ring.snapshotContiguous(aroundMs, before, clipMs + SLACK_MS);
  if (near) return near;
  const newest = access.ring.newestWallMs();
  return newest === null ? null : access.ring.snapshotContiguous(newest, before + SLACK_MS, 0);
}

function round(x: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(x * f) / f;
}

function levels(samples: Int16Array): {
  peakDb: number | null;
  rmsDb: number | null;
  fullScale: number;
} {
  let peak = 0;
  let sum = 0;
  let fullScale = 0;
  for (const v of samples) {
    const a = Math.abs(v);
    if (a > peak) peak = a;
    if (v === 32767 || v === -32768) fullScale++;
    sum += v * v;
  }
  const db = (x: number) => (x > 0 ? round(20 * Math.log10(x), 2) : null);
  return {
    peakDb: db(peak / 32768),
    rmsDb: samples.length > 0 ? db(Math.sqrt(sum / samples.length) / 32768) : null,
    fullScale,
  };
}

/** 16 kHz mono PCM16 as a WAV file. */
export function encodeWav(samples: Int16Array): Uint8Array {
  const out = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(out.buffer);
  const tag = (at: number, s: string) => {
    for (let i = 0; i < 4; i++) out[at + i] = s.charCodeAt(i);
  };
  tag(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  tag(8, "WAVE");
  tag(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, RATE, true);
  view.setUint32(28, RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  tag(36, "data");
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) view.setInt16(44 + i * 2, samples[i] ?? 0, true);
  return out;
}
