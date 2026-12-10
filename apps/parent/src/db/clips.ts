import type { Database } from "bun:sqlite";
import type { Outcome } from "../outcome.ts";
import { couldBeMissed, RETRY_MAX_MS, RETRY_MIN_MS, type RetryClip } from "../retry.ts";
import {
  clipsWithJudging,
  DISSENT,
  type JudgingColumns,
  type Mismatch,
  type OutcomeContext,
} from "./judging.ts";

// Clips and the blobs holding their audio.

/**
 * fired and near_miss come from the device; pre_wake_miss is carved from
 * the pre-wake ring before a fired clip (prewake.ts, ADR 0022).
 */
export type CaptureReason = "fired" | "near_miss" | "pre_wake_miss";
export type AudioOrigin = "device_pcm" | "rtsp_aac_32k";

export type ClipRow = {
  id: string;
  device_id: string;
  source_ref: string;
  audio_sha256: string;
  captured_at: string;
  ingested_at: string;
  capture_reason: CaptureReason;
  wake_word: string;
  engine: string;
  score: number | null;
  threshold: number | null;
  peak_db: number | null;
  rms_db: number | null;
  clipped_samples: number;
  /** Longest run of consecutive full-scale samples; NULL until measured (clipping.ts). */
  clipped_longest_run: number | null;
  duration_ms: number;
  sensitivity_json: string | null;
  source_meta_json: string;
  /** The collection session it was recorded in (ADR 0020), if any. */
  collection_session_id: string | null;
  /** A pre-wake miss: the fired clip it was found before. */
  parent_clip_id: string | null;
  /** Where the audio came from: the device's clip, or the ring's 32 kbit/s AAC. */
  audio_origin: AudioOrigin;
  /** A derived clip: how it was made (prewake.ts), as JSON. */
  derivation_json: string | null;
};

export function clipExists(db: Database, deviceId: string, sourceRef: string): boolean {
  return (
    db
      .query<{ n: number }, [string, string]>(
        "SELECT count(*) AS n FROM clips WHERE device_id = ? AND source_ref = ?",
      )
      .get(deviceId, sourceRef)?.n !== 0
  );
}

/**
 * Records a clip and its audio blob in one transaction. Returns false when
 * the device already had a clip with this source_ref (nothing changes).
 */
export function insertClip(
  db: Database,
  clip: ClipRow,
  blob: { size: number; mediaType: string },
): boolean {
  return db.transaction(() => {
    db.query(
      `INSERT INTO blobs (sha256, size, media_type, privacy_class, created_at)
       VALUES (?, ?, ?, 'audio', ?) ON CONFLICT DO NOTHING`,
    ).run(clip.audio_sha256, blob.size, blob.mediaType, clip.ingested_at);
    const result = db
      .query(
        `INSERT INTO clips (id, device_id, source_ref, audio_sha256, captured_at, ingested_at,
           capture_reason, wake_word, engine, score, threshold, peak_db, rms_db,
           clipped_samples, clipped_longest_run, duration_ms, sensitivity_json, source_meta_json,
           collection_session_id, parent_clip_id, audio_origin, derivation_json)
         VALUES ($id, $device_id, $source_ref, $audio_sha256, $captured_at, $ingested_at,
           $capture_reason, $wake_word, $engine, $score, $threshold, $peak_db, $rms_db,
           $clipped_samples, $clipped_longest_run, $duration_ms, $sensitivity_json, $source_meta_json,
           $collection_session_id, $parent_clip_id, $audio_origin, $derivation_json)
         ON CONFLICT (device_id, source_ref) DO NOTHING`,
      )
      .run(clip);
    return result.changes === 1;
  })();
}

export interface ClipFilter {
  deviceId?: string;
  reason?: CaptureReason;
  /** The engine the clip reports, e.g. "vsWakeWord". */
  engine?: string;
  /** Inclusive lower bound on captured_at (ISO). */
  from?: string;
  /** Exclusive upper bound on captured_at (ISO). */
  to?: string;
  /** The judges' weighted outcome (outcome.ts). */
  outcome?: Outcome;
  /** The outcome is against the device. */
  mismatch?: Mismatch;
  /** A counted judge voted against the outcome. */
  dissent?: boolean;
  /** "any": recorded in some collection session; otherwise that session's id. */
  session?: string;
}

export type ClipListRow = ClipRow & JudgingColumns;

// Builds the WHERE clause for a filter. Values are always bound, never
// interpolated.
function where(filter: ClipFilter): { sql: string; params: Record<string, string> } {
  const parts: string[] = [];
  const params: Record<string, string> = {};
  if (filter.deviceId) {
    parts.push("c.device_id = $deviceId");
    params.deviceId = filter.deviceId;
  }
  if (filter.reason) {
    parts.push("c.capture_reason = $reason");
    params.reason = filter.reason;
  }
  if (filter.engine) {
    parts.push("c.engine = $engine");
    params.engine = filter.engine;
  }
  if (filter.from) {
    parts.push("c.captured_at >= $from");
    params.from = filter.from;
  }
  if (filter.to) {
    parts.push("c.captured_at < $to");
    params.to = filter.to;
  }
  if (filter.outcome) {
    parts.push("c.outcome = $outcome");
    params.outcome = filter.outcome;
  }
  if (filter.mismatch) {
    parts.push("c.mismatch = $mismatch");
    params.mismatch = filter.mismatch;
  }
  if (filter.dissent) parts.push(DISSENT);
  if (filter.session === "any") {
    parts.push("c.collection_session_id IS NOT NULL");
  } else if (filter.session) {
    parts.push("c.collection_session_id = $session");
    params.session = filter.session;
  }
  return { sql: parts.length ? `WHERE ${parts.join(" AND ")}` : "", params };
}

// Counting and stepping need the judging columns only to filter on them.
function source(
  filter: ClipFilter,
  ctx: OutcomeContext,
): { sql: string; params: Record<string, string | number> } {
  return filter.outcome || filter.mismatch || filter.dissent
    ? clipsWithJudging(ctx)
    : { sql: "clips c", params: {} };
}

/** Newest first, then by id so equal times have a stable order. */
export function listClips(
  db: Database,
  filter: ClipFilter,
  page: { limit: number; offset: number },
  ctx: OutcomeContext,
): { rows: ClipListRow[]; total: number } {
  const w = where(filter);
  const from = source(filter, ctx);
  const total =
    db
      .query<{ n: number }, Record<string, string | number>>(
        `SELECT count(*) AS n FROM ${from.sql} ${w.sql}`,
      )
      .get({ ...from.params, ...w.params })?.n ?? 0;
  const all = clipsWithJudging(ctx);
  const rows = db
    .query<ClipListRow, Record<string, string | number>>(
      `SELECT c.* FROM ${all.sql} ${w.sql}
       ORDER BY c.captured_at DESC, c.id DESC LIMIT $limit OFFSET $offset`,
    )
    .all({ ...all.params, ...w.params, limit: page.limit, offset: page.offset });
  return { rows, total };
}

/** One clip with its judging columns. */
export function getClip(db: Database, id: string, ctx: OutcomeContext): ClipListRow | null {
  const all = clipsWithJudging(ctx);
  return db
    .query<ClipListRow, Record<string, string | number>>(
      `SELECT c.* FROM ${all.sql} WHERE c.id = $id`,
    )
    .get({ ...all.params, id });
}

/** One clip's own row, without judging. */
export function getClipRow(db: Database, id: string): ClipRow | null {
  return db.query<ClipRow, [string]>("SELECT * FROM clips WHERE id = ?").get(id);
}

/** The clips just newer and just older than `clip` within the same filter. */
export function clipNeighbours(
  db: Database,
  clip: ClipRow,
  filter: ClipFilter,
  ctx: OutcomeContext,
): { newer: string | null; older: string | null } {
  const w = where(filter);
  const from = source(filter, ctx);
  const and = w.sql ? `${w.sql} AND` : "WHERE";
  const params = { ...from.params, ...w.params, at: clip.captured_at, id: clip.id };
  const newer = db
    .query<{ id: string }, Record<string, string | number>>(
      `SELECT c.id FROM ${from.sql} ${and} (c.captured_at > $at OR (c.captured_at = $at AND c.id > $id))
       ORDER BY c.captured_at ASC, c.id ASC LIMIT 1`,
    )
    .get(params);
  const older = db
    .query<{ id: string }, Record<string, string | number>>(
      `SELECT c.id FROM ${from.sql} ${and} (c.captured_at < $at OR (c.captured_at = $at AND c.id < $id))
       ORDER BY c.captured_at DESC, c.id DESC LIMIT 1`,
    )
    .get(params);
  return { newer: newer?.id ?? null, older: older?.id ?? null };
}

/**
 * The fired clips the judges say yes to that could be retries of any of
 * `rows` (retry.ts): on the same device, RETRY_MIN_MS to RETRY_MAX_MS after
 * a near miss or uncertain clip among them. Matching is left to retry.ts;
 * this only narrows the clips to look at. Each such clip gets its own
 * window, so the device-and-time index reads only those few seconds, however
 * far apart the clips on a filtered page are; outcomes are then computed
 * only when some fired clip is in a window.
 */
export function possibleRetries(
  db: Database,
  rows: readonly ClipListRow[],
  ctx: OutcomeContext,
): RetryClip[] {
  const windows = rows
    .filter((r) => couldBeMissed({ kind: r.capture_reason, outcome: r.outcome }))
    .map((r) => {
      const at = Date.parse(r.captured_at);
      return {
        d: r.device_id,
        f: new Date(at + RETRY_MIN_MS).toISOString(),
        t: new Date(at + RETRY_MAX_MS).toISOString(),
      };
    });
  if (windows.length === 0) return [];
  const fired = db
    .query<{ id: string }, [string]>(
      `SELECT DISTINCT f.id FROM json_each(?) w
       JOIN clips f INDEXED BY clips_device_time
         ON f.device_id = json_extract(w.value, '$.d')
        AND f.captured_at >= json_extract(w.value, '$.f')
        AND f.captured_at <= json_extract(w.value, '$.t')
       WHERE f.capture_reason = 'fired'`,
    )
    .all(JSON.stringify(windows))
    .map((r) => r.id);
  if (fired.length === 0) return [];
  const all = clipsWithJudging(ctx);
  return db
    .query<
      {
        id: string;
        device_id: string;
        wake_word: string;
        captured_at: string;
        capture_reason: "fired";
        outcome: Outcome;
      },
      Record<string, string | number>
    >(
      `SELECT c.id, c.device_id, c.wake_word, c.captured_at, c.capture_reason, c.outcome
       FROM ${all.sql}
       WHERE c.id IN (SELECT value FROM json_each($ids)) AND c.outcome = 'yes'`,
    )
    .all({ ...all.params, ids: JSON.stringify(fired) })
    .map((r) => ({
      id: r.id,
      deviceId: r.device_id,
      wakeWord: r.wake_word,
      capturedAt: r.captured_at,
      kind: r.capture_reason,
      outcome: r.outcome,
    }));
}

/** Every engine any stored clip reports, for the engine filter. */
export function clipEngines(db: Database): string[] {
  return db
    .query<{ engine: string }, []>("SELECT DISTINCT engine FROM clips ORDER BY engine")
    .all()
    .map((r) => r.engine);
}

export interface ClipSummary {
  total: number;
  last24h: { fired: number; nearMiss: number; preWakeMiss: number };
  lastClipAt: string | null;
}

export function clipSummary(db: Database, since: string): ClipSummary {
  const row = db
    .query<
      {
        total: number;
        fired: number | null;
        near: number | null;
        prewake: number | null;
        last: string | null;
      },
      [string]
    >(
      `SELECT count(*) AS total,
         sum(captured_at >= ?1 AND capture_reason = 'fired') AS fired,
         sum(captured_at >= ?1 AND capture_reason = 'near_miss') AS near,
         sum(captured_at >= ?1 AND capture_reason = 'pre_wake_miss') AS prewake,
         max(captured_at) AS last
       FROM clips`,
    )
    .get(since);
  return {
    total: row?.total ?? 0,
    last24h: {
      fired: row?.fired ?? 0,
      nearMiss: row?.near ?? 0,
      preWakeMiss: row?.prewake ?? 0,
    },
    lastClipAt: row?.last ?? null,
  };
}
