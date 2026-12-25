import type { Database } from "bun:sqlite";
import type { BlobStore } from "./blobs.ts";
import { longestFullScaleRun } from "./clipping.ts";
import type { ContextRecordings } from "./contexts.ts";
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
import { type RingSnapshot, type RtspRing, toAdts } from "./kiosk/rtsp-ring.ts";
import type { Logger } from "./log.ts";
import { encodeWav, readWav } from "./wav.ts";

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
// store (until a slice becomes a clip, or a context recording is turned on)
// or a log. A job's samples are zeroed
// and dropped when its slices are stored, when it is 15 minutes old, when
// collection is paused, when the device's ring stops (turned off, removed,
// settings changed) and when Wakewright stops. At most MAX_PENDING jobs are
// held; a new one pushes out the oldest.
//
// Context recordings (ADR 0023) use the same match: on a device that has
// them turned on, near misses are looked for in the ring too, and once a
// clip is found the seconds around it go to contexts.ts. Near misses are
// never searched for missed wake words. The clips of one poll are handled
// together, so a burst decodes each stretch of the ring once. On a device
// without them each fired clip is looked at on its own, and only the
// audio its search needs is decoded.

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
/**
 * With context recordings on, how long to wait after a poll stored a clip:
 * enough for the second after it to arrive, whatever the device's clock says.
 */
const CONTEXT_SETTLE_MS = 2000;
/** A near miss this much older than the ring is not looked for at all. */
const TOO_OLD_MARGIN_MS = 60_000;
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
  | "nothing_to_search"
  /** A near miss: looked for only for its context recording. */
  | "context_only"
  /** A near miss on a device without context recordings. */
  | "not_wanted";

interface Alignment {
  correlation: number;
  peakRatio: number;
  fullSearch: boolean;
}

/** One unbroken stretch of a ring, decoded; the clips of one poll may share it. */
interface DecodedRun {
  /** The ring and the run in it: a replaced ring numbers its runs afresh. */
  ring: RtspRing;
  runId: number;
  startWallMs: number;
  endWallMs: number;
  deviceStartWallMs: number | null;
  /** Its first sample is DECODER_WARMUP_SAMPLES after the stretch's start. */
  pcm: Int16Array;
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
  contexts: ContextRecordings;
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
  private readonly contexts: ContextRecordings;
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
  /** Batches run one after another: they decode everything the ring holds. */
  private queue: Promise<unknown> = Promise.resolve();
  private stopped = false;

  constructor(options: PrewakeOptions) {
    this.db = options.db;
    this.blobs = options.blobs;
    this.contexts = options.contexts;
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
   * The clips one poll stored, oldest first. A device's clips are looked at
   * together once the ring holds all of them when it stores context
   * recordings; otherwise each fired clip once the ring holds it. Clips
   * nobody wants are skipped at once.
   */
  handleClips(clips: readonly ClipRow[]): void {
    if (this.stopped) return;
    const batches = new Map<string, ClipRow[]>();
    for (const clip of clips) {
      if (!this.contexts.wanted(clip)) {
        if (clip.capture_reason !== "fired" || !this.rings.access(clip.device_id)) continue;
      }
      if (!this.contexts.enabled(clip.device_id)) {
        this.later([clip], 0, () => this.processBatch([clip]));
        continue;
      }
      const batch = batches.get(clip.device_id);
      if (batch) batch.push(clip);
      else batches.set(clip.device_id, [clip]);
    }
    for (const batch of batches.values()) {
      this.later(batch, CONTEXT_SETTLE_MS, () => {
        this.queue = this.queue.then(() => this.processBatch(batch));
      });
    }
  }

  // Runs `look` once the ring should hold all of the clips, `least` ms from now or more.
  private later(clips: readonly ClipRow[], least: number, look: () => unknown): void {
    const newest = Math.max(...clips.map((c) => Date.parse(c.captured_at)));
    const wait = this.settle
      ? Math.min(MAX_SETTLE_WAIT_MS, Math.max(least, newest + SETTLE_MS - this.now()))
      : 0;
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      look();
    }, wait);
    this.timers.add(timer);
  }

  /** Looks at one clip on its own. */
  async process(clip: ClipRow): Promise<PrewakeStatus> {
    const runs: DecodedRun[] = [];
    try {
      return await this.look(clip, runs);
    } finally {
      for (const run of runs) run.pcm.fill(0);
    }
  }

  private async processBatch(clips: readonly ClipRow[]): Promise<void> {
    const runs: DecodedRun[] = [];
    try {
      for (const clip of clips) {
        try {
          await this.look(clip, runs);
        } catch (error) {
          this.log.error("pre-wake slicing failed", {
            clip: clip.id,
            error: (error as Error).message,
          });
          this.contexts.skip(clip, "error");
        }
      }
    } catch (error) {
      this.log.error("pre-wake batch failed", { error: (error as Error).message });
    } finally {
      for (const run of runs) run.pcm.fill(0);
    }
  }

  // Finds one clip in the ring, stores its context recording if its device
  // has them on, and queues a slice job if it fired. `runs` holds what this
  // batch has decoded so far.
  private async look(clip: ClipRow, runs: DecodedRun[]): Promise<PrewakeStatus> {
    const log = this.log.child({ device_id: clip.device_id, clip: clip.id });
    const fired = clip.capture_reason === "fired";
    const recording = this.contexts.wanted(clip);
    if (!fired && !recording) return "not_wanted";
    if (this.stopped) return "paused";
    if (openPause(this.db)) {
      this.contexts.skip(clip, "paused");
      return "paused";
    }
    const access = this.rings.access(clip.device_id);
    const device = getDevice(this.db, clip.device_id);
    if (!access?.config || !device || device.rtsp_enabled !== 1) {
      this.contexts.skip(clip, "stream_down");
      return "no_ring";
    }

    const firedAt = Date.parse(clip.captured_at);
    const clipPcm = await this.clipPcm(clip);
    if (!clipPcm) {
      this.contexts.skip(clip, "clip_unreadable");
      return "no_audio";
    }
    const clipMs = Math.round(clipPcm.length / PER_MS);
    const around = firedAt - clipMs / 2;
    // Why the ring lacks a clip.
    const missing = () => (access.connected ? "gap" : "stream_down");
    if (!fired && access.ring.runAt(around) === null) {
      const age = this.now() - firedAt;
      if (age > access.ring.seconds * 1000 + TOO_OLD_MARGIN_MS) {
        clipPcm.fill(0);
        this.contexts.skip(clip, "too_old");
        return "alignment_failed";
      }
    }

    let whole: DecodedRun | null;
    try {
      whole = recording
        ? sharedRun(access, access.config, around, runs)
        : searchRun(access, access.config, around, clipMs, runs);
    } catch (error) {
      clipPcm.fill(0);
      if (!(error instanceof AacDecodeError)) throw error;
      log.warn("pre-wake audio could not be decoded", { code: error.code });
      this.contexts.skip(clip, "decode_failed");
      return "decode_failed";
    }
    if (!whole) {
      clipPcm.fill(0);
      log.info("pre-wake alignment_failed: the ring holds no audio of the clip");
      this.contexts.skip(clip, missing());
      return "alignment_failed";
    }
    // The part of the stretch this clip needs: the pre-roll before it, with
    // room either side for the search. Not a copy.
    const view = viewFor(whole, access, around, clipMs);
    const run = whole.pcm.subarray(view.from, view.to);

    try {
      // Decoded sample 0 is the run's sample DECODER_WARMUP_SAMPLES.
      const startMs =
        (whole.deviceStartWallMs ?? whole.startWallMs) +
        (DECODER_WARMUP_SAMPLES + view.from) / PER_MS;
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
        const complete = whole.startWallMs <= firedAt - clipMs && whole.endWallMs >= firedAt;
        this.contexts.skip(clip, complete ? "match_failed" : missing(), alignment);
        return "alignment_failed";
      }
      const clipStart = view.from + aligned.offset;
      const stretch = {
        startMs: whole.startWallMs + DECODER_WARMUP_SAMPLES / PER_MS,
        pcm: whole.pcm,
      };
      await this.contexts.save(clip, stretch, clipStart, clipStart + clipPcm.length, alignment);
      if (!fired) return "context_only";
      // The WAV starts where whole milliseconds before the trigger begin, so
      // every time the worker and the parent exchange is an exact sample.
      const trigger = aligned.offset + clipPcm.length;
      const first = trigger % PER_MS;
      const triggerMs = (trigger - first) / PER_MS;
      const durationMs = triggerMs - TRIGGER_GUARD_MS;
      if (durationMs < MIN_SLICE_MS) return "nothing_to_search";
      const masks = this.masks(clip, triggerMs, durationMs);
      const open = durationMs - masks.reduce((n, m) => n + m.endMs - m.startMs, 0);
      if (open < MIN_SLICE_MS) return "nothing_to_search";

      const job: Pending = {
        id: Bun.randomUUIDv7(),
        deviceId: clip.device_id,
        fired: clip,
        pcm: run.slice(first, first + durationMs * PER_MS),
        triggerMs,
        masks,
        alignment,
        createdAt: this.now(),
        lease: null,
        submitting: false,
      };
      if (this.stopped || openPause(this.db) || !this.rings.access(clip.device_id)) {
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

function holds(run: DecodedRun, atMs: number): boolean {
  return run.startWallMs <= atMs && atMs < run.endWallMs;
}

// The run a clip is looked for in: the one that holds the moment `aroundMs`
// (on the parent's clock, which may be off), or the newest when none does.

// All of it, decoded once for the clips of a batch. Null when the ring is
// empty. Runs are told apart by the ring's own ids, never by their times: a
// short reconnect leaves two that are closer than the clocks can be trusted.
function sharedRun(
  access: RingAccess,
  config: Uint8Array,
  aroundMs: number,
  runs: DecodedRun[],
): DecodedRun | null {
  const { ring } = access;
  const at = ring.runAt(aroundMs);
  const id = at ?? ring.newestRun();
  const known = runs.find((r) => r.ring === ring && r.runId === id);
  if (known) return known;
  const all = (ring.seconds + 1) * 1000;
  const moment = at === null ? ring.newestWallMs() : aroundMs;
  return decodeRun(
    ring,
    moment === null ? null : ring.snapshotContiguous(moment, all, all),
    config,
    runs,
  );
}

// Only the part of it the search for missed wake words needs.
function searchRun(
  access: RingAccess,
  config: Uint8Array,
  aroundMs: number,
  clipMs: number,
  runs: DecodedRun[],
): DecodedRun | null {
  const { ring } = access;
  const before = access.preRollSeconds * 1000 + clipMs + SLACK_MS;
  let snapshot = ring.snapshotContiguous(aroundMs, before, clipMs + SLACK_MS);
  if (!snapshot) {
    const newest = ring.newestWallMs();
    if (newest !== null) snapshot = ring.snapshotContiguous(newest, before + SLACK_MS, 0);
  }
  return decodeRun(ring, snapshot, config, runs);
}

// Decodes a snapshot into `runs`, whose owner zeroes it.
function decodeRun(
  ring: RtspRing,
  snapshot: RingSnapshot | null,
  config: Uint8Array,
  runs: DecodedRun[],
): DecodedRun | null {
  if (!snapshot) return null;
  try {
    checkAudioConfig(config);
    const adts = toAdts(snapshot.units, config);
    try {
      const run = {
        ring,
        runId: snapshot.runId,
        startWallMs: snapshot.startWallMs,
        endWallMs: snapshot.endWallMs,
        deviceStartWallMs: snapshot.deviceStartWallMs,
        pcm: decodeAdts(adts).pcm,
      };
      runs.push(run);
      return run;
    } finally {
      adts.fill(0);
    }
  } finally {
    for (const unit of snapshot.units) unit.fill(0);
  }
}

// The samples of a run to look in for a clip centred at `aroundMs`: the
// pre-roll, the clip and SLACK_MS either side, or the newest that long when
// the run does not hold that moment.
function viewFor(run: DecodedRun, access: RingAccess, aroundMs: number, clipMs: number) {
  const before = access.preRollSeconds * 1000 + clipMs + SLACK_MS;
  const held = holds(run, aroundMs);
  const fromMs = held ? aroundMs - before : run.endWallMs - before - SLACK_MS;
  const toMs = held ? aroundMs + clipMs + SLACK_MS : Number.POSITIVE_INFINITY;
  const sample = (ms: number) =>
    Math.max(
      0,
      Math.min(
        run.pcm.length,
        Math.round((ms - run.startWallMs) * PER_MS) - DECODER_WARMUP_SAMPLES,
      ),
    );
  return { from: sample(fromMs), to: sample(toMs) };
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
