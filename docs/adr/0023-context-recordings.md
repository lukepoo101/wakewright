# 0023 Context recordings: the seconds around a clip

- Status: accepted
- Date: 2026-12-25
- Amends: [0022 The pre-wake ring](0022-rtsp-prewake-ring.md)

## Context

A device's clip is 3 seconds long and ends the moment its engine decides.
Many clips therefore end right on the wake word. A model that needs a moment
longer looks as if it missed, and a clip cannot be used to test one fairly or
to train on what follows the word. The device saves nothing after that
moment.

The pre-wake ring ([ADR 0022](0022-rtsp-prewake-ring.md)) already receives
the audio before and after every clip, matches fired clips to it by their
waveform, and throws the rest away.

What follows a wake word is a command. Storing it is a different promise to
the household from the one ADR 0022 made, so it needs its own switch.

## Decision

- **A separate recording beside the clip.** The clip's own audio, hash,
  scores and verdicts never change. A context recording is one WAV of 2 s
  before the clip, the clip itself and up to 1 s after it, all cut from the
  ring. One source means no joint between the device's PCM and the stream's
  AAC; the price is that the recording is lossy, so it is always labelled
  `rtsp_aac_32k` and must not be mixed unlabelled with `device_pcm` clips.
- **Off by default, per device, and only with the ring on.** Turning the ring
  off, forgetting its settings, or a new address or RTSP port turns it off
  too, unless the same request turns it on: it never comes back on by itself,
  or follows a device to a stream it was not chosen for.
- **Fired clips and near misses.** Near misses are matched for their
  recording only; they are never searched for missed wake words. Pre-wake
  misses get none.
- **Matched or nothing.** The place comes from ADR 0022's waveform match,
  with the same thresholds, never from the clocks. All of the 2 s before
  must be there, unbroken. After the clip, whatever unbroken audio exists is
  kept, up to 1 s, and its real length is stored. Whether it overlaps a pause
  is decided on the parent's clock, from the matched audio's place in the
  ring, because pauses are kept on that clock and the device's may be off.
- **A reason when there is none.** `clip_contexts` holds at most one row per
  clip, written once: the recording (file hash, where the clip starts and
  ends in samples, total length, match score) or a reason.

  | Reason            | Meaning                                                     |
  | ----------------- | ----------------------------------------------------------- |
  | `stream_down`     | The stream was not connected                                |
  | `gap`             | The audio around the clip was broken or had only just begun |
  | `too_old`         | A near miss collected long after the ring had moved on      |
  | `match_failed`    | The ring has that moment, but the clip did not match it     |
  | `decode_failed`   | The stream's audio could not be decoded                     |
  | `clip_unreadable` | The clip's own file could not be read                       |
  | `paused`          | Collection was paused during the recording or before saving |
  | `error`           | The recording could not be written; the server log says why |

- **Saved before the search can stop.** The recording is stored as soon as
  the match succeeds, before the slicer decides whether there is anything to
  search. A failure to store it never stops the search.
- **One decode for a burst.** The clips one poll stored are handled
  together, 2 to 10 s later, and each unbroken stretch of the ring is decoded
  once for all of them. With the setting off, the search for missed wake
  words reads and decodes exactly what it did before.
- **It goes with its clip.** The row is deleted by the database with the clip
  (`ON DELETE CASCADE`). The file is deleted by a clean-up that runs at
  start-up and every hour and looks only at blobs of the class
  `audio_context` that nothing refers to. The blob's row is written before
  its file, so a crash cannot leave a file the clean-up does not know.
- **Judges never get it.** The worker API is unchanged and serves the
  original only.
- **Old ring audio is dropped.** A ring whose newest audio is 6 minutes old
  is zeroed. Before, a stream that stayed down kept its last audio in memory
  until it came back. Clips polled late (polls back off for up to 5 minutes)
  can still match until then.

## Consequences

- With it on, Wakewright stores the start of commands and whatever anyone
  near the tablet says in those seconds, including for near misses, when
  nobody meant to talk to it. The switch, the clip page and
  [privacy.md](../privacy.md) say so.
- About 192 KB per clip on top of its 96 KB.
- Clips stored before it was turned on, or while the stream was down, never
  get one: the audio is gone.
- The device's wake sound may be in the last second.
- A backup made before a clip is deleted still holds its recording.

## Going back to 0.6.0

0.6.0 refuses to start on schema 10. Either restore the
`pre-migrate-v9-…sqlite3` copy Wakewright writes to `backups/` before it
migrates, which loses everything collected since, or keep everything but the
context recordings. For that, stop Wakewright and delete the files of these
blobs (`blobs/sha256/ab/cd/<sha256>`):

```sql
SELECT sha256 FROM blobs WHERE privacy_class = 'audio_context'
  AND NOT EXISTS (SELECT 1 FROM clips WHERE audio_sha256 = blobs.sha256);
```

Then run this and start 0.6.0:

```sql
BEGIN;
DROP TABLE clip_contexts;
DELETE FROM blobs WHERE privacy_class = 'audio_context'
  AND NOT EXISTS (SELECT 1 FROM clips WHERE audio_sha256 = blobs.sha256);
UPDATE blobs SET privacy_class = 'audio' WHERE privacy_class = 'audio_context';
ALTER TABLE devices DROP COLUMN rtsp_context;
PRAGMA user_version = 9;
COMMIT;
```

`apps/parent/test/migrate.test.ts` runs exactly this.
