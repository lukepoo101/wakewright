# Kiosk Satellite devices

Wakewright collects from [Kiosk Satellite](https://github.com/jxlarrea/kiosk-satellite)
through its remote administration API. It reads: it logs in, reads the
device's health and settings, lists the saved wake word activations and
fetches their audio. It never installs anything. It changes settings in two
cases only: the wake word sensitivity during a
[collection session](#collection-sessions) you start, which it always puts
back, and the camera stream switch, if you turn on
[stream resets](#reset-a-stuck-camera-stream-optional).

## Turn on wake word diagnostics

A device keeps clips only while **wake word diagnostics** are on. With them
on, it keeps its last 10 wake word activations and its last 10 near misses
(the score reached 75% of the threshold without firing), each with a
3-second clip. Turning them off deletes those recordings on the device.

1. On the device, open Kiosk Satellite's settings (swipe in from the left
   edge), or open the device's remote admin page in a browser.
2. Go to **Voice Satellite**, then **Wake word diagnostics**.
3. Turn on **Enable wake word diagnostics**.

The device's card in Wakewright says "Diagnostics: On" at its next check
(within five minutes, or at once with **Check now**).

## What Wakewright needs

- **Address**: the device's IP address or host name. A bare address gets
  `http://` and port 2324. If you turned on HTTPS in Kiosk Satellite, enter
  `https://…`; the certificate must be one the Wakewright host trusts (a
  self-signed certificate is not accepted yet).
- **Password**: the remote administration password set in Kiosk Satellite
  under Device, Remote Administration. Wakewright stores it encrypted and
  uses it to get a one-day login token.

## How collection works

Wakewright asks each device for its saved clips every 10 seconds
(`WAKEWRIGHT__COLLECTOR__INTERVAL_SECONDS`) and copies the ones it does not
have. Because a device keeps only 10 of each kind, clips are lost if more
than 10 arrive while Wakewright is stopped or cannot reach the device; the
device card then says "Some clips may have been missed".

**Pause** in the top bar stops collection. Clips a device saves while
collection is paused are never stored, even after you resume. Pausing does
not change anything on the device, except that it ends a running collection
session, which puts its settings back, and lets a
[stream reset](#reset-a-stuck-camera-stream-optional) under way finish.

## Collection sessions

A collection session gathers many clips in a few minutes: for a time limit
you choose, one tablet listens at its most sensitive and Wakewright keeps
every wake word and near miss it saves. Walk round the room saying the
wake word, or just talk or leave the TV on, then stop. Start one from
**Devices** (**Collection session** on the device) or from **Home**.

The tablet stays live: with its sensitivity at the maximum it wakes often
and may act on whatever is said next, as it always does when it wakes.
Tell the people in the room.

What it changes, and nothing else:

| Setting                                     | During the session                               |
| ------------------------------------------- | ------------------------------------------------ |
| Wake word engine (`voice.wake_word_engine`) | microWakeWord by default, or the engine you pick |
| Wake word sensitivity                       | Very sensitive                                   |
| Fine-tune sensitivity                       | its maximum, +10                                 |

The wake words stay as they are, so only engines that have the tablet's
wake words are offered. microWakeWord is suggested because it wakes most
readily when turned right up. A tablet in a Kiosk Satellite fleet (leading
or following) keeps its engine and sensitivity, which the fleet keeps the
same across tablets; only its fine-tune, which each tablet keeps for
itself, is raised. Switching engine makes Home Assistant reload the
tablet's connection, a few seconds without voice at the start and end.

How it keeps the tablet safe:

1. Before changing anything, Wakewright reads the tablet's settings and
   saves the values it is about to change.
2. It changes them with the same login it collects with, and reads them
   back. If the tablet refuses any of them, it puts back whatever changed
   and the session does not start: nothing is left changed.
3. It puts them back when you press **Stop**, when the time limit runs out
   (Wakewright ends it, even with no page open), when you pause collection
   and, if Wakewright stopped or crashed during a session, as soon as it
   starts again. Each time it reads the tablet again to confirm every value
   is back.
4. If the tablet cannot be reached, it keeps trying (after 5 seconds, then
   less often, at most every 2 minutes) and Home and Devices show "… is
   still in collection mode: could not put its settings back yet" until a
   read confirms them. **Try again now** retries at once. A tablet in this
   state cannot be removed or moved to another address.

During a session the tablet is checked every 2 seconds instead of every 10,
because it keeps only 10 of each kind. Each clip from it is tagged with the
session: its page links to the session, and **Clips** can be filtered to
clips from any session or one session. Its "device settings then" are the
boosted settings. The note you give (saying the wake word, not saying it,
mixed) is kept with the session for training later; it does not change
what the judges decide. **Collection sessions** (from Home) lists every
session: when, how long, its clips, the note, how it ended and whether its
settings were confirmed back. Each session's page also lists every change
Wakewright wrote to the tablet. [ADR 0020](adr/0020-collection-sessions.md)
records the decision.

## Pre-wake audio buffer (optional)

When the tablet misses a wake word, people usually say it again, so the
missed attempt is in the seconds before the clip that fired. The device
keeps no audio of them. With the pre-wake buffer on, Wakewright holds a
device's most recent audio in memory and, after each wake word, looks
through it for ones the tablet missed ([ADR 0022](adr/0022-rtsp-prewake-ring.md)).

It is off by default. To turn it on:

1. In Kiosk Satellite, turn on the **camera stream (RTSP)** with **audio**
   and **TLS**, and set a streaming username and password.
2. In Wakewright, edit the device and tick **Keep the last … seconds of
   the tablet's audio in memory**.
3. Enter the stream's port (8554 unless you changed it), the username and
   the password. The host is always the device's address; Wakewright
   connects to `rtsps://<address>:<port>/camera`.
4. Press **Test and inspect certificate**. Kiosk Satellite's certificate is
   self-signed, so the first test says it is not trusted and shows its
   SHA-256 fingerprint.
5. Check that the fingerprint matches the one Kiosk Satellite shows for
   its certificate, then press **Pin this certificate and test again**.
6. Save. The device's card shows **Pre-wake buffer: Connected** and how
   many seconds are held.

The connection's rules:

- **Always encrypted and authenticated.**
  - Plain `rtsp://` is never used.
  - The certificate must match the pin, or come from a CA the Wakewright
    host trusts. Nothing is sent before that check.
  - Passwords go only as Digest hashes.
- **What it holds:** audio only, never video. The **Seconds before a wake
  word to keep** setting (10 to 60, default 30) plus 20 seconds, in memory.
- **When it is dropped:** at once when you pause collection, turn the
  buffer off, change its settings, remove the device or stop Wakewright,
  and once nothing new has come from the stream for 6 minutes.
- **The camera stays on.** Kiosk Satellite starts the camera for any
  stream client and keeps it running while Wakewright is connected, so
  the tablet uses more power and the camera is in use. Tell the people in
  the room.
- **It never affects collecting clips.** If the stream drops (the tablet
  restarts, Wi-Fi), Wakewright reconnects on its own, waiting longer each
  time, up to 2 minutes.

| Pre-wake buffer message                           | What to do                                                                                   |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| The tablet's certificate is not trusted           | Compare the fingerprint with Kiosk Satellite's and pin it.                                   |
| The certificate does not match the pinned one     | The tablet made a new certificate, or another device answered. Pin again only if they match. |
| No TLS connection                                 | Turn on TLS for the camera stream in Kiosk Satellite.                                        |
| The tablet rejected the RTSP username or password | Enter the streaming username and password set in Kiosk Satellite.                            |
| The camera stream has no audio                    | Turn on audio for the camera stream.                                                         |
| The tablet's camera stream could not start        | Check the camera in Kiosk Satellite; Wakewright keeps trying. If it stays, see below.        |

### Reset a stuck camera stream (optional)

When its camera drops out a few times, Kiosk Satellite (2026.12.36 and
earlier) can stop streaming for good: the card keeps saying "The tablet's
camera stream could not start" although the camera works. Switching **Enable
camera streaming** off and on in Kiosk Satellite brings it back. This is
[a fault in the app](https://github.com/jxlarrea/kiosk-satellite/issues/2145);
the option here is a workaround until it is fixed.

With **Reset the camera stream when it gets stuck** on, under the pre-wake
buffer's settings, Wakewright does that for you
([ADR 0024](adr/0024-camera-stream-resets.md)). It is off by default, and
turns off with the buffer or when you change the tablet's address or RTSP
port.

- It acts only when the stream has been refused for 5 minutes, the tablet
  itself answers, and its camera and streaming are on. If you turned either
  off, Wakewright leaves it off.
- It never leaves streaming off. If the tablet goes away in between,
  Wakewright keeps trying, also after a restart, and the card says so.
- It resets a tablet at most once an hour, and less often while that does not
  help. **Stream reset** on the card shows the last one and how it went.
- Other viewers of the stream are cut off for a few seconds.
- **Fleets:** if the leader's fleet profile includes the **Camera** category,
  a reset of the leader also switches its followers' streams. Leave the
  option off there, or exclude the setting from the profile.

### Context recordings (optional)

A clip ends the moment the tablet decides, often right on the wake word.
With **Save a context recording with each new clip** on, under the pre-wake
buffer's settings, Wakewright also stores each new wake word and near miss
with 2 seconds before it and up to 1 second after it
([ADR 0023](adr/0023-context-recordings.md)).

> **This saves the start of commands and other people's speech.** Tell the
> people in the room, and read [privacy.md](privacy.md) first. It is off by
> default. Turning the buffer off, or changing the tablet's address or RTSP
> port, turns it off again.

- The clip page plays the recording under the clip, or says why there is
  none. The usual reasons are that the camera stream was not connected, or
  that its audio had a gap.
- The clip itself does not change, and judges hear only the clip.
- The recording comes from the camera stream's 32 kbit/s AAC, not the
  tablet's own clip. Label it as such (`audioOrigin`) if you train on it.
- Clips collected before you turned it on have no recording.

Scripts can read `context` from `GET /api/v1/clips` and fetch the audio from
`GET /api/v1/clips/{id}/context/audio`, with the same sign-in as the clip's
own audio. `clipStartSample` and `clipEndSample` say where the clip sits in
it, and `afterMs` how much audio really follows it.

## What a clip shows

- **Score and threshold** are the device's own record of the clip. Each
  engine scores on its own scale: microWakeWord and openWakeWord report a
  probability from 0 to 1, vsWakeWord a match score with thresholds around 10. So every clip names its engine, the Clips list can be filtered by
  engine, and the score bar always shows the score against that clip's own
  threshold: the mark in the middle is the threshold, and a score of twice
  the threshold or more fills the bar. Bars of different engines compare
  fairly; the numbers only within one engine.
- **Device settings then** (engine, wake words, sensitivity, fine-tune) are
  shown only when Wakewright read them from the device within 5 minutes of
  the moment the clip was recorded, and they name the clip's own engine.
  Wakewright reads them again whenever new clips arrive, so a clip collected
  as it happens has them. A device that is added hands over the clips it
  already saved, perhaps days old and recorded under other settings; those,
  and clips collected after a long outage, say the settings are not known.
  [ADR 0014](adr/0014-device-settings-of-a-clip.md) explains the choice.
- **Clipping** is the number of samples at full scale, as the device
  counted them, always shown on the clip's page. A clip is flagged
  **Clipped** only when at least 3 of them are in a row (Wakewright measures
  the runs from the audio). A single full-scale sample is a peak touching
  the limit for 1/16,000 of a second and is not audible; distortion comes
  from the waveform being flattened against the limit, which takes
  consecutive samples. 3 is the threshold Audacity's
  [Find Clipping](https://manual.audacityteam.org/man/find_clipping.html)
  uses by default.
- **Wake words**: a device can hold the same wake word in both of its
  slots; Wakewright lists each wake word once.

## When a device shows a problem

| Message                                | What to do                                                                           |
| -------------------------------------- | ------------------------------------------------------------------------------------ |
| Cannot connect to the device           | Check the address, that the device is on, and that remote administration is running. |
| The device did not answer in time      | Usually a sleeping device or weak Wi-Fi; Wakewright retries with growing intervals.  |
| The device rejected the password       | Edit the device and enter the current remote administration password.                |
| The device is refusing logins for now  | Too many wrong passwords were tried; wait a few minutes.                             |
| The device's answer was not understood | The address may point at something else, or the app may need updating.               |
| The stored password cannot be read     | Wakewright's secret key changed; edit the device and enter its password again.       |
| Wake word diagnostics are off          | Turn them on as above.                                                               |
