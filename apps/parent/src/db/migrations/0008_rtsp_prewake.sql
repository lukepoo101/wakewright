-- 0008_rtsp_prewake: per-device settings for the pre-wake ring (ADR 0022),
-- an opt-in RTSPS audio-only connection whose last (pre-roll + 20) seconds
-- of audio are held in RAM and never stored. Off for every existing device.
--
-- - rtsp_enabled: 1 keeps a connection open while collection is not paused.
-- - rtsp_port: the device's RTSPS port. The host always comes from the
--   device's address and the path is always /camera, so no URL is stored.
-- - rtsp_username, rtsp_secret_id: the camera stream's Digest credentials.
--   The password is a `secrets` row of kind 'rtsp_password', encrypted like
--   the device password (ADR 0012) and never returned by any API.
-- - rtsp_pre_roll_seconds: how much audio before a wake word to keep.
-- - rtsp_tls_sha256: the pinned SHA-256 of the device's certificate (lower
--   case hex), or NULL to require a certificate from a trusted CA.

ALTER TABLE devices ADD COLUMN rtsp_enabled INTEGER NOT NULL DEFAULT 0
  CHECK (rtsp_enabled IN (0, 1));
ALTER TABLE devices ADD COLUMN rtsp_port INTEGER
  CHECK (rtsp_port IS NULL OR rtsp_port BETWEEN 1 AND 65535);
ALTER TABLE devices ADD COLUMN rtsp_username TEXT;
ALTER TABLE devices ADD COLUMN rtsp_secret_id TEXT REFERENCES secrets(id);
ALTER TABLE devices ADD COLUMN rtsp_pre_roll_seconds INTEGER
  CHECK (rtsp_pre_roll_seconds IS NULL OR rtsp_pre_roll_seconds BETWEEN 10 AND 60);
ALTER TABLE devices ADD COLUMN rtsp_tls_sha256 TEXT
  CHECK (rtsp_tls_sha256 IS NULL OR (length(rtsp_tls_sha256) = 64
    AND rtsp_tls_sha256 NOT GLOB '*[^0-9a-f]*'));
