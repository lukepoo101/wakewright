-- 0011_stream_resets: automatic resets of a tablet's camera stream (ADR 0024),
-- a workaround for a tablet that keeps answering 503 after its camera
-- dropped out.
--
-- - devices.rtsp_auto_reset: 1 lets Wakewright switch the tablet's
--   `camera.rtsp.enabled` off and on again. Off for every existing device,
--   and turned off whenever the pre-wake ring is.
-- - stream_resets: one row per reset, written before the setting is touched,
--   so a reset cut short by a crash is finished at the next start.

ALTER TABLE devices ADD COLUMN rtsp_auto_reset INTEGER NOT NULL DEFAULT 0
  CHECK (rtsp_auto_reset IN (0, 1));

CREATE TABLE stream_resets (
  id TEXT PRIMARY KEY,                  -- UUIDv7
  device_id TEXT NOT NULL REFERENCES devices(id),
  -- {source, config}: the tablet that was switched off, as the device was set
  -- up then. Streaming is turned on there, whatever the device says later.
  target_json TEXT NOT NULL,
  -- restoring: streaming may be off, and is being turned on until the tablet
  -- reports it on; watching: it is on, waiting for the stream; done.
  state TEXT NOT NULL CHECK (state IN ('restoring', 'watching', 'done')),
  unavailable_since TEXT NOT NULL,      -- when the stream first answered 503
  started_at TEXT NOT NULL,
  -- 1 once "on" was about to be written: the tablet had streaming off.
  on_written INTEGER NOT NULL DEFAULT 0 CHECK (on_written IN (0, 1)),
  on_attempts INTEGER NOT NULL DEFAULT 0, -- failed tries to turn it on
  last_error TEXT,
  on_confirmed_at TEXT,                 -- the tablet reported streaming on again
  -- not_switched: the tablet never switched streaming off, so nothing was reset.
  outcome TEXT CHECK (outcome IN ('worked', 'not_helped', 'not_switched', 'unknown')),
  finished_at TEXT,
  CHECK ((state = 'done') = (outcome IS NOT NULL)),
  CHECK (state = 'restoring' OR on_confirmed_at IS NOT NULL)
) STRICT;
CREATE INDEX stream_resets_device ON stream_resets(device_id);
-- One unfinished reset per device.
CREATE UNIQUE INDEX stream_resets_one_open ON stream_resets(device_id) WHERE state != 'done';
