# 0022 The pre-wake ring: RTSPS audio held in RAM

- Status: accepted
- Date: 2026-12-10
- Amends: [0008 Read-only device access](0008-read-only-device-access.md),
  [0016 Judging](0016-judging-queue-and-agreement.md)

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
  device did not save, so judging will also see clips that come from the
  ring. This first step only buffers; nothing reaches the judging queue
  yet. The next step decodes the AAC in the parent with symphonia compiled
  to WebAssembly (MPL-2.0, so ADR 0001 holds). It aligns the snapshot with
  the fired clip by cross-correlation, and a worker carves the missed wake
  words. Each one is stored as a clip derived from the fired clip and
  judged like any other.

## Consequences

- With the ring on, the tablet's camera and video encoder run all the time,
  using power and warming the tablet. A household that does not accept
  that leaves it off; nothing else changes.
- Up to 60 seconds of room audio before every wake word exists in the
  parent's memory while it runs. It is gone on pause or stop, but a memory
  dump of a running parent could contain it.
- `devtools/fake-kiosk` serves the camera stream over RTSPS like the real
  server, with a certificate made in memory, so the whole path is tested
  without a tablet. The real encoder (Android MediaCodec rather than
  FFmpeg) still needs one live check before the slicer ships.
