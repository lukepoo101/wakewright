-- 0009_prewake_misses: clips carved from the pre-wake ring (ADR 0022).
--
-- - capture_reason gains 'pre_wake_miss': a wake word the device missed,
--   found in the seconds before a fired clip and cut from the ring's audio.
-- - parent_clip_id: the fired clip it was found before. Set to NULL if
--   that clip is ever deleted.
-- - audio_origin: 'device_pcm' for the device's own clip (every existing
--   row), 'rtsp_aac_32k' for audio decoded from the camera stream's 32 kbit/s
--   AAC, which scores slightly lower on wake word models.
-- - derivation_json: how a derived clip was made (slicer version, match,
--   what was heard, the alignment's correlation and offsets).
--
-- SQLite cannot widen a CHECK constraint, so `clips` is rebuilt with
-- SQLite's procedure for other schema changes: the runner turns foreign key
-- enforcement off for this migration (judge_results, judge_leases and
-- judge_tests point at clips), runs it in one transaction, checks
-- PRAGMA foreign_key_check before committing and turns enforcement back on
-- (src/db/migrate.ts). Every row, id and index is kept, so nothing that
-- points at a clip changes and nothing is judged again.

CREATE TABLE clips_v2 (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(id),
  source_ref TEXT NOT NULL,             -- the device's id for the entry (Kiosk: ms epoch);
                                        -- prewake:<fired source_ref>:<word end, ms from the trigger>
  audio_sha256 TEXT NOT NULL REFERENCES blobs(sha256),
  captured_at TEXT NOT NULL,
  ingested_at TEXT NOT NULL,
  capture_reason TEXT NOT NULL CHECK (capture_reason IN ('fired', 'near_miss', 'pre_wake_miss')),
  wake_word TEXT NOT NULL,
  engine TEXT NOT NULL,
  score REAL,
  threshold REAL,
  peak_db REAL,
  rms_db REAL,
  clipped_samples INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  sensitivity_json TEXT,                -- sensitivity the device reported when the clip arrived
  source_meta_json TEXT NOT NULL,       -- the raw entry: phonemes, edit distance, trigger...
  clipped_longest_run INTEGER,
  collection_session_id TEXT REFERENCES collection_sessions(id),
  parent_clip_id TEXT REFERENCES clips(id) ON DELETE SET NULL,
  audio_origin TEXT NOT NULL DEFAULT 'device_pcm'
    CHECK (audio_origin IN ('device_pcm', 'rtsp_aac_32k')),
  derivation_json TEXT,
  UNIQUE (device_id, source_ref)
) STRICT;

INSERT INTO clips_v2 (id, device_id, source_ref, audio_sha256, captured_at, ingested_at,
  capture_reason, wake_word, engine, score, threshold, peak_db, rms_db, clipped_samples,
  duration_ms, sensitivity_json, source_meta_json, clipped_longest_run, collection_session_id)
SELECT id, device_id, source_ref, audio_sha256, captured_at, ingested_at, capture_reason,
  wake_word, engine, score, threshold, peak_db, rms_db, clipped_samples, duration_ms,
  sensitivity_json, source_meta_json, clipped_longest_run, collection_session_id
FROM clips;

DROP TABLE clips;
ALTER TABLE clips_v2 RENAME TO clips;

CREATE INDEX clips_time ON clips(captured_at DESC, id DESC);
CREATE INDEX clips_device_time ON clips(device_id, captured_at DESC);
CREATE INDEX clips_collection_session ON clips(collection_session_id)
  WHERE collection_session_id IS NOT NULL;
CREATE INDEX clips_parent ON clips(parent_clip_id) WHERE parent_clip_id IS NOT NULL;
