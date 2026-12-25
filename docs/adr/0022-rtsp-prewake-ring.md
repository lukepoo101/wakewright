# 0022 The pre-wake ring: RTSPS audio held in RAM

- Status: accepted
- Date: 2026-12-10
- Amends: [0008 Read-only device access](0008-read-only-device-access.md),
  [0016 Judging](0016-judging-queue-and-agreement.md)
- Amended by: [0023 Context recordings](0023-context-recordings.md),
  [0024 Camera stream resets](0024-camera-stream-resets.md)

## Context

A device saves 3 seconds around each wake word that fired. When it misses
one, people usually say the wake word again, so the misses sit in the
seconds before a fired clip, and the device keeps no audio of them. Those
misses are the most useful clips Wakewright could collect.

Kiosk Satellite's camera stream (RTSP, `CameraRtspServer.kt`) can carry
the tablet's microphone as AAC-LC, 16 kHz mono at 32 kbit/s, the same
audio its wake word engine hears. Its maintainer declined a pre-wake
buffer in the app itself, so Wakewright has to read the stream. The
stream has properties to design around:

- It may be plain RTSP or RTSPS, with or without credentials.
- Any DESCRIBE starts the tablet's camera and H.264 encoder, which keep
  running while a client stays connected, even one that sets up audio
  only.
- Its Digest authentication refuses any request carrying `qop`.
- Audio stops while the browser pauses the microphone, so silence on the
  wire does not mean the connection is dead.

## Decision

- **Opt-in per device, off by default.** A device can hold a pre-wake ring
  setting: on or off, the RTSPS port (default 8554), a username, a
  password, the seconds to keep before a wake word (10 to 60, default 30)
  and an optional pinned certificate fingerprint.
- **Encrypted and authenticated only.** Wakewright connects over TLS 1.2 or
  1.3 (`rtsps://`) and never over plain RTSP. It needs a username and
  password and answers only a Digest MD5 challenge without `qop`. It
  refuses a server that offers only Basic, and one that asks for no
  credentials at all (a tablet with no streaming username answers
  DESCRIBE without a challenge).
- **The certificate is checked before any byte of RTSP is sent.**
  - With a pinned SHA-256 of the leaf certificate, it must match exactly.
    Kiosk Satellite makes its own self-signed certificate, so this is the
    usual case.
  - Without a pin, the certificate must chain to a CA the server trusts and
    name the host.
  - There is no "ignore certificate errors" switch.
  - "Test" reports the fingerprint it saw, read by a handshake that sends
    nothing, so the user can compare it with the one Kiosk Satellite shows
    and pin it.
- **No free URL.** The host always comes from the device's address and the
  path is always `/camera`. Only the port is stored, so the setting cannot
  point the parent at another server. A stored password is used only at
  the host and port it was saved for. A test needs the same address and
  port. A change of host or RTSP port needs the password entered again to
  keep the ring on. A new host or port with the ring left off forgets the
  password and the pinned certificate, unless a new password comes with
  it.
- **The password is a secret like the device password**
  ([ADR 0012](0012-device-password-encryption.md)): kind `rtsp_password`,
  AES-256-GCM, bound to its row. It is never returned by any API or logged,
  and it is deleted with the setting or the device.
- **Audio only.** Wakewright sets up the audio track alone
  (`RTP/AVP/TCP;interleaved=0-1`) and never sets up the video track. It
  sends GET_PARAMETER every 30 seconds and treats the answer as the
  liveness signal, not the audio.
- **RAM only.** Each device's last (pre-roll + 20) seconds of AAC access
  units are held in a fixed buffer of about 300 KB at the default, beside
  their RTP timestamps. Nothing is written to the database, the blob store
  or a log.
  - The buffer is split into contiguous runs wherever the RTP timestamp
    does not advance by 1,024. That happens when the microphone pauses,
    frames are dropped or the connection is lost; the 32-bit wrap is not a
    gap.
  - A snapshot never crosses a run.
- **Strict lifecycle.** The connection closes and the buffer is zeroed at
  once in each of these cases:
  - collection is paused;
  - the ring is turned off;
  - the device is removed;
  - its settings change (it then reconnects with an empty buffer);
  - Wakewright stops.

  A dropped connection is retried with backoff (2 seconds, doubling to 2
  minutes; at least a minute after a failure the user must fix). Clip
  polling is independent and never waits for it.

- **Amends ADR 0008.** Reading the camera stream is a read, but a
  side-effecting one: the tablet's camera runs while Wakewright is
  connected. The UI and the privacy notes say so where the ring is turned
  on.
- **Amends ADR 0016.** For the first time, the parent holds audio the
  device did not save, and judging sees clips that come from the ring.
- **Decoding in the parent, without native code.** symphonia 0.6.1's
  AAC-LC decoder is compiled to WebAssembly (`apps/parent/aac-wasm`, size
  optimised, about 147 KB) and bundled into the distroless Bun image.
  symphonia is MPL-2.0: file-level copyleft that ADR 0001 allows. The
  crates are listed in `NOTICE`, the licence check reads the crate's
  `Cargo.lock`, and CI rebuilds the module with the pinned toolchain and
  fails if it differs byte for byte. The decoder resamples nothing: AAC at
  16 kHz mono comes out as PCM16, and the first 2,048 samples after each
  decoder start are discarded.
- **Alignment or nothing.** The run is matched to the fired clip by
  FFT normalised cross-correlation, ±3 seconds around the offset the
  timestamps predict and then over the whole run. It must reach a
  correlation of 0.80 and beat the best peak more than 50 ms away by 1.5
  times. Otherwise the job is dropped with an `alignment_failed` log:
  wall-clock times are never trusted instead.
- **Jobs in RAM only.** After a poll batch is stored, each fired clip with
  a ring becomes a job held in memory, never in SQLite or the blob store.
  The job's audio stops 1.5 s before the fired wake word. Masks cover 3 s
  before to 1 s after each clip the device saved, and everything up to 1 s
  after an earlier fired clip, so no wake word is found twice. At most 10
  jobs wait (the oldest is dropped); one is leased for 2 minutes and
  dropped after 15. Every drop zeroes the audio, as does each case of the
  lifecycle above.
- **Worker protocol 4.** A worker that offers `prewake_slicer` claims these
  jobs only when no clip is waiting for it, downloads the audio from
  memory and answers with millisecond offsets and its version only
  ([workers.md](../workers.md#pre-wake-slice-jobs-protocol-4)). Wakewright's
  worker offers it once Parakeet and a pinned Silero VAD are ready. It
  runs the VAD (threshold 0.5, 300 ms padding, segments of at most 15 s),
  sets the gain as for transcription, and listens with the loaded
  Parakeet with word times. It matches the wake word exactly. Fuzzy
  matching (edit distance 2, words of 4 letters or more, within 25 s of the
  trigger) is off unless `WAKEWRIGHT__PREWAKE__FUZZY_MATCH` is on.
- **Child clips.** The parent cuts each slice from its own copy and stores
  it with `capture_reason` `pre_wake_miss`, `parent_clip_id` (set to null
  if the fired clip is deleted), `audio_origin` `rtsp_aac_32k` and a
  `derivation_json` that records how it was found. Its `source_ref`
  (`prewake:<fired ref>:<word end ms>`) makes storing idempotent. It enters
  judging like any other clip; an `stt` yes on it counts as a missed wake.
  Migration 0009 rebuilds `clips` for the new columns with foreign keys
  checked before it commits.

## Consequences

- With the ring on, the tablet's camera and video encoder run all the time,
  using power and warming the tablet. A household that does not accept
  that leaves it off; nothing else changes.
- Up to 60 seconds of room audio before every wake word exists in the
  parent's memory while it runs. It is gone on pause or stop, but a memory
  dump of a running parent could contain it.
- `devtools/fake-kiosk` serves the camera stream over RTSPS like the real
  server, with a certificate made in memory, so the whole path is tested
  without a tablet. Its AAC is synthetic, so alignment fails in development;
  tests build matching audio in code. The real encoder (Android MediaCodec
  rather than FFmpeg) still needs one live check on a tablet.
- A pre-wake miss was found by Parakeet, so Parakeet agreeing with it
  proves little. The UI says so and asks for an independent judge.
