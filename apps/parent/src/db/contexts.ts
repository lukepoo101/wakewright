import type { Database } from "bun:sqlite";
import type { AudioOrigin } from "./clips.ts";

// Context recordings (ADR 0023): the seconds around a clip, or why there are
// none. One row per clip, deleted with it.

/** Why a clip has no context recording. */
export const CONTEXT_REASONS = [
  "stream_down",
  "gap",
  "too_old",
  "match_failed",
  "decode_failed",
  "clip_unreadable",
  "paused",
  "error",
] as const;
export type ContextReason = (typeof CONTEXT_REASONS)[number];

/** The `blobs.privacy_class` of context audio: what the clean-up may delete. */
const CONTEXT_CLASS = "audio_context";

export type ContextRow = {
  clip_id: string;
  reason: ContextReason | null;
  audio_sha256: string | null;
  audio_origin: AudioOrigin;
  clip_start_sample: number | null;
  clip_end_sample: number | null;
  total_samples: number | null;
  match_correlation: number | null;
  match_peak_ratio: number | null;
  created_at: string;
};

export function getContext(db: Database, clipId: string): ContextRow | null {
  return db
    .query<ContextRow, [string]>("SELECT * FROM clip_contexts WHERE clip_id = ?")
    .get(clipId);
}

/** The contexts of these clips, by clip id. */
export function contextsOf(db: Database, clipIds: readonly string[]): Map<string, ContextRow> {
  const rows = db
    .query<ContextRow, [string]>(
      "SELECT * FROM clip_contexts WHERE clip_id IN (SELECT value FROM json_each(?))",
    )
    .all(JSON.stringify(clipIds));
  return new Map(rows.map((r) => [r.clip_id, r]));
}

/** Writes a clip's row once; false when it has one, or the clip is gone. */
export function insertContext(db: Database, c: ContextRow): boolean {
  return (
    db
      .query(
        `INSERT INTO clip_contexts (clip_id, reason, audio_sha256, audio_origin,
           clip_start_sample, clip_end_sample, total_samples, match_correlation,
           match_peak_ratio, created_at)
         SELECT $clip_id, $reason, $audio_sha256, $audio_origin, $clip_start_sample,
           $clip_end_sample, $total_samples, $match_correlation, $match_peak_ratio, $created_at
         WHERE EXISTS (SELECT 1 FROM clips WHERE id = $clip_id)
         ON CONFLICT (clip_id) DO NOTHING`,
      )
      .run(c).changes === 1
  );
}

export function insertContextBlob(db: Database, b: { sha256: string; size: number; at: string }) {
  db.query(
    `INSERT INTO blobs (sha256, size, media_type, privacy_class, created_at)
     VALUES (?, ?, 'audio/wav', '${CONTEXT_CLASS}', ?) ON CONFLICT DO NOTHING`,
  ).run(b.sha256, b.size, b.at);
}

/** Context audio no clip's row points at any more. */
export function unusedContextBlobs(db: Database): string[] {
  return db
    .query<{ sha256: string }, []>(
      `SELECT sha256 FROM blobs b WHERE privacy_class = '${CONTEXT_CLASS}'
         AND NOT EXISTS (SELECT 1 FROM clip_contexts WHERE audio_sha256 = b.sha256)
         AND NOT EXISTS (SELECT 1 FROM clips WHERE audio_sha256 = b.sha256)`,
    )
    .all()
    .map((r) => r.sha256);
}

export function deleteBlobRow(db: Database, sha256: string): void {
  db.query("DELETE FROM blobs WHERE sha256 = ?").run(sha256);
}
