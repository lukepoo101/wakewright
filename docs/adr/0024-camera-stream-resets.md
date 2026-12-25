# 0024 Camera stream resets: a second write to a device

- Status: accepted
- Date: 2026-12-25
- Amends: [0008 Read-only device access](0008-read-only-device-access.md),
  [0022 The pre-wake ring](0022-rtsp-prewake-ring.md)

## Context

The pre-wake ring needs the tablet's camera stream. In Kiosk Satellite
2026.12.36 and earlier versions, a camera that drops out a few times while
streaming leaves the stream off for good: the app counts the failures and
never forgets them, so it answers every viewer with 503 until it restarts or
one of its streaming settings changes. The camera itself works again by then.
The fault is reported upstream as
[kiosk-satellite#2145](https://github.com/jxlarrea/kiosk-satellite/issues/2145).

Until it is fixed there, someone has to notice and switch **Enable camera
streaming** off and on by hand. Meanwhile the ring holds nothing.

## Decision

Wakewright may write to a device in one more case, a **camera stream reset**:
it switches `camera.rtsp.enabled` off and on again. This is a workaround, to
be removed once a fixed app is what people run.

- **Off by default, per device, and only with the ring on.** Turning the ring
  off, or a new address or RTSP port, turns it off too, unless the same
  request turns it on.
- **That setting only.** The source has one method for it, which takes on or
  off and no key.
- **Only for this fault.** All of these must hold:
  - every connection attempt for 5 minutes was answered 503. Any other
    outcome, such as a tablet that cannot be reached, starts the wait again;
  - the tablet's API answers, and its app has been running for 5 minutes, so
    a tablet that is restarting or updating is left alone;
  - the tablet reports its camera and its streaming on. If the owner turned
    either off, nothing is written;
  - collection is not paused, and no collection session is open.
- **Never left off.** A row in `stream_resets`, with the tablet's address, is
  stored before "off" is written. From then on Wakewright writes "on" and
  reads it back until the tablet reports it, retrying after 5 seconds,
  doubling to a minute. When it is not known whether "off" arrived, it first
  waits for the request timeout once more. This goes on whatever the tablet
  answered to "off", after a crash or restart, and when the option or the ring
  is turned off or collection is paused meanwhile. Until it is confirmed the
  device cannot be removed or given another address, and its card says that
  streaming may be off.
- **Few logins.** One login is kept and reused. After a failed or refused
  login it waits 15 minutes, doubling to an hour, because a tablet counts
  failed logins and then refuses the collector's too. Editing the device tries
  again at once. A tablet that is not ready is looked at again after a minute,
  doubling to an hour.
- **At most once an hour per device.** The stream then has 5 minutes to
  connect. Each reset in a row that did not help doubles the wait, up to a
  day. If the tablet refuses "off", nothing was reset: that is recorded as
  such and doubles the wait too. The device card shows the last reset, its
  result and the earliest next one.
- **No trust in the system clock.** Durations are measured on a monotonic
  clock, so a clock step neither starts a reset early nor holds up an "on".
  That clock does not outlive the process: after a restart a pending "on" is
  tried at once, and a tablet that was reset before waits at least another
  hour.
- **Traceable.** Each reset is stored, and each write and result logged.

## Consequences

- Other viewers of the stream are cut off for a few seconds. They were
  getting 503 anyway.
- An owner who turns streaming off in the few seconds while Wakewright has it
  off cannot be told apart from Wakewright, and streaming goes on again.
- **Fleets.** The app does not mark this setting as per device. A leader
  whose fleet profile includes the **Camera** category copies it to its
  followers, so a reset of that leader also switches their streams off and
  on. A follower in such a fleet has its value kept by the leader. Leave the
  option off there, or exclude the setting from the profile.
- It does not stop the camera from dropping out. That cause is not known.
- The fake device accepts this write, so tests cover the reset, a refused or
  lost write, an unreachable device and a restart.

## Going back to 0.7.0

0.7.0 refuses to start on schema 11. First check that no reset is under way:
this must return nothing.

```sql
SELECT device_id FROM stream_resets WHERE state = 'restoring';
```

Then stop Wakewright, run this and start 0.7.0. It loses only the option and
the history of resets.

```sql
BEGIN;
DROP TABLE stream_resets;
ALTER TABLE devices DROP COLUMN rtsp_auto_reset;
PRAGMA user_version = 10;
COMMIT;
```

`apps/parent/test/migrate.test.ts` runs exactly this.
