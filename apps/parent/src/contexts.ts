import type { Database } from "bun:sqlite";
import type { BlobStore } from "./blobs.ts";
import type { ClipRow } from "./db/clips.ts";
import { openPause, pausedBetween } from "./db/collection.ts";
import {
  type ContextReason,
  deleteBlobRow,
  getContext,
  insertContext,
  insertContextBlob,
  unusedContextBlobs,
} from "./db/contexts.ts";
import { getDevice } from "./db/devices.ts";
import type { Logger } from "./log.ts";
import { encodeWav } from "./wav.ts";

// Context recordings (ADR 0023): about 2 s before a clip, the clip itself
// and up to 1 s after it, all cut from the device's pre-wake ring and stored
// beside the clip. The clip's own audio never changes and judges never see
// the context. prewake.ts finds the clip in the ring and calls save(), or
// skip() with the reason there is nothing to save.
//
// Its audio belongs to its clip: the row goes with the clip (ON DELETE
// CASCADE) and sweep() then deletes the file, at start-up and every hour.
// The blob's row is written before its file, so a crash in between leaves
// something sweep() can find rather than a forgotten recording.

const RATE = 16_000;
/** Audio kept before the clip. All of it, unbroken, or nothing is saved. */
export const CONTEXT_BEFORE_MS = 2000;
/** Audio kept after the clip, at most. */
export const CONTEXT_AFTER_MS = 1000;
const BEFORE = (CONTEXT_BEFORE_MS * RATE) / 1000;
const AFTER = (CONTEXT_AFTER_MS * RATE) / 1000;
const SWEEP_MS = 60 * 60_000;

export interface MatchScore {
  correlation: number;
  peakRatio: number;
}

/** One unbroken stretch of the stream, decoded. */
export interface Stretch {
  /** The parent's clock (ms) at its first sample. */
  startMs: number;
  pcm: Int16Array;
}

export class ContextRecordings {
  private readonly db: Database;
  private readonly blobs: BlobStore;
  private readonly log: Logger;
  private readonly now: () => number;
  /** Audio being written now, which sweep() must leave alone. */
  private readonly writing = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(options: { db: Database; blobs: BlobStore; log: Logger; now?: () => number }) {
    this.db = options.db;
    this.blobs = options.blobs;
    this.log = options.log.child({ component: "context" });
    this.now = options.now ?? Date.now;
  }

  /** Deletes leftovers now and every hour. */
  start(): void {
    this.sweep();
    this.timer = setInterval(() => this.sweep(), SWEEP_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Whether the device stores context recordings now. */
  enabled(deviceId: string): boolean {
    const device = getDevice(this.db, deviceId);
    return device?.rtsp_enabled === 1 && device.rtsp_context === 1;
  }

  /** Whether this clip should get one: turned on, saved by the device, and not decided yet. */
  wanted(clip: ClipRow): boolean {
    return (
      clip.capture_reason !== "pre_wake_miss" &&
      this.enabled(clip.device_id) &&
      getContext(this.db, clip.id) === null
    );
  }

  /** Records why a clip has no context recording. */
  skip(clip: ClipRow, reason: ContextReason, match: MatchScore | null = null): void {
    if (!this.wanted(clip)) return;
    const stored = insertContext(this.db, {
      clip_id: clip.id,
      reason,
      audio_sha256: null,
      audio_origin: "rtsp_aac_32k",
      clip_start_sample: null,
      clip_end_sample: null,
      total_samples: null,
      match_correlation: match?.correlation ?? null,
      match_peak_ratio: match?.peakRatio ?? null,
      created_at: new Date(this.now()).toISOString(),
    });
    if (stored) {
      this.log.info("no context recording", { clip: clip.id, device_id: clip.device_id, reason });
    }
  }

  /**
   * Cuts and stores the context of a clip found at samples
   * [clipStart, clipEnd) of `run`. Pauses are on the parent's clock, so the
   * recording's times come from the run, never from the clip's timestamp.
   * Never throws: the pre-wake search goes on whatever happens here.
   */
  async save(
    clip: ClipRow,
    run: Stretch,
    clipStart: number,
    clipEnd: number,
    match: MatchScore,
  ): Promise<void> {
    try {
      if (!this.wanted(clip)) return;
      if (clipStart < BEFORE) return this.skip(clip, "gap", match);
      const from = clipStart - BEFORE;
      const to = Math.min(run.pcm.length, clipEnd + AFTER);
      const ms = (samples: number) => (samples * 1000) / RATE;
      const starts = new Date(run.startMs + ms(from)).toISOString();
      const ends = new Date(run.startMs + ms(to)).toISOString();
      const paused = () => openPause(this.db) !== null || pausedBetween(this.db, starts, ends);
      if (paused()) return this.skip(clip, "paused", match);

      const wav = encodeWav(run.pcm.subarray(from, to));
      const sha256 = this.blobs.hash(wav);
      this.writing.add(sha256);
      let stored = false;
      try {
        const createdAt = new Date(this.now()).toISOString();
        insertContextBlob(this.db, { sha256, size: wav.length, at: createdAt });
        await this.blobs.put(wav);
        // Collection may have been paused, the setting turned off or the
        // clip deleted while the file was written.
        if (!this.wanted(clip)) return;
        if (paused()) return this.skip(clip, "paused", match);
        stored = insertContext(this.db, {
          clip_id: clip.id,
          reason: null,
          audio_sha256: sha256,
          audio_origin: "rtsp_aac_32k",
          clip_start_sample: clipStart - from,
          clip_end_sample: clipEnd - from,
          total_samples: to - from,
          match_correlation: match.correlation,
          match_peak_ratio: match.peakRatio,
          created_at: createdAt,
        });
      } finally {
        wav.fill(0);
        this.writing.delete(sha256);
        if (!stored) this.sweep();
      }
      if (stored) {
        this.log.info("stored a context recording", {
          clip: clip.id,
          device_id: clip.device_id,
          after_ms: ms(to - clipEnd),
        });
      }
    } catch (error) {
      this.log.error("could not store a context recording", {
        clip: clip.id,
        error: (error as Error).message,
      });
      try {
        this.skip(clip, "error", match);
      } catch {
        // The database refused that too; the clip simply has no row.
      }
    }
  }

  /** Deletes context audio whose clip or row is gone: the file, then its row. */
  sweep(): number {
    let deleted = 0;
    try {
      for (const sha256 of unusedContextBlobs(this.db)) {
        if (this.writing.has(sha256)) continue;
        this.blobs.remove(sha256);
        deleteBlobRow(this.db, sha256);
        deleted++;
      }
    } catch (error) {
      this.log.error("context clean-up failed", { error: (error as Error).message });
    }
    if (deleted > 0) this.log.info("deleted context audio no clip uses", { deleted });
    return deleted;
  }
}
