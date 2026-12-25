-- 0010_context_recordings: the seconds around a clip, cut from the pre-wake
-- ring and stored beside the clip, which never changes (ADR 0023).
--
-- - devices.rtsp_context: 1 stores a context recording for each new fired
--   and near-miss clip. Off for every existing device, and turned off
--   whenever the ring is.
-- - clip_contexts: at most one row per clip, written once: the recording, or
--   why there is none. Deleted with its clip; the audio file goes with the
--   next clean-up (contexts.ts), which finds it by its privacy class,
--   'audio_context' in blobs.

ALTER TABLE devices ADD COLUMN rtsp_context INTEGER NOT NULL DEFAULT 0
  CHECK (rtsp_context IN (0, 1));

CREATE TABLE clip_contexts (
  clip_id TEXT PRIMARY KEY REFERENCES clips(id) ON DELETE CASCADE,
  reason TEXT                           -- why there is no recording; NULL when there is
    CHECK (reason IN ('stream_down', 'gap', 'too_old', 'match_failed', 'decode_failed',
      'clip_unreadable', 'paused', 'error')),
  audio_sha256 TEXT REFERENCES blobs(sha256),
  audio_origin TEXT NOT NULL DEFAULT 'rtsp_aac_32k' CHECK (audio_origin = 'rtsp_aac_32k'),
  clip_start_sample INTEGER,            -- where the clip starts and ends in the recording
  clip_end_sample INTEGER,              -- (16 kHz; the end is exclusive)
  total_samples INTEGER,
  match_correlation REAL,               -- how well the clip matched the stream; also kept when
  match_peak_ratio REAL,                -- the match failed
  created_at TEXT NOT NULL,
  CHECK ((reason IS NULL) = (audio_sha256 IS NOT NULL)),
  CHECK (audio_sha256 IS NULL OR (clip_start_sample >= 0 AND clip_end_sample > clip_start_sample
    AND total_samples >= clip_end_sample AND match_correlation IS NOT NULL
    AND match_peak_ratio IS NOT NULL))
) STRICT;
CREATE INDEX clip_contexts_audio ON clip_contexts(audio_sha256) WHERE audio_sha256 IS NOT NULL;
