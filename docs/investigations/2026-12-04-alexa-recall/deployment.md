# Deployment and operations

How the round 2 models went onto the tablets, how the fleet was handled,
how manifests and cutoffs fit together, how each change was verified, and
how to roll back.

Wakewright played no part in this. It reads from devices and changes
nothing except during a collection session
([ADR 0020](../../adr/0020-collection-sessions.md)); installing a model is
outside its scope. Every change below was made through Kiosk Satellite's
remote administration API by the orchestrating agent, at the owner's
explicit request each time. Addresses, credentials, device and profile
identifiers are left out.

## Current state

Since 2026-12-06 20:53:57 UTC, all three tablets run:

- **Model:** `E5_clean_soup_tau2`, `alexa.tflite`, 55,856 bytes, SHA-256
  `d0b31c3ada927e7caf25949746e8bf3c9c75c437f48354614c9d7a2baf0eadaf`.
- **Manifest:** the high-recall manifest, uploaded as `alexa.json`
  (SHA-256 `50e200e4d2ecfb587d69ef525a3f1afb2469cf02e5ec5db47a15a88e4f62bc2c`):
  `probability_cutoff` 0.644, `sliding_window_size` 5.
- **Settings:** Very sensitive, wake word Fine-tune 0 on every tablet.
  The "Stop" wake word's Fine-tune was left as it was (Office 5, Kitchen
  3, Bedroom 3).
- **Effective cutoff:** 0.644 × 0.90 = 0.580, or 0.644 × 0.85 = 0.547
  while the tablet plays audio.

The round 2 report recommended the balanced manifest (effective 0.65).
The owner asked for the fixed model with the high-recall manifest instead;
no reason was recorded with that instruction. For context only: at the
start of the investigation the owner had said that missed wake words
concerned them more than false wakes for now. In the final evaluation the
high-recall point had the highest recall of the three (95.6% on the old
holdout, 100% on the fresh clips) and the most public false accepts (0.89
an hour on both locked streams, against 0.48 for balanced and 0.55 for the
old stock setting); see [final evaluation](round-2-final-evaluation.md).
**No field data from after this change has been analysed.**

What it means for Wakewright's data:

- Every clip recorded since 2026-12-06 17:13:10 UTC on Office, and since
  17:15:49 UTC on Kitchen and Bedroom, was selected by a fine-tuned model,
  not by stock, and since 20:53:57 UTC by `E5` at
  0.58. Clips before and after are different populations.
- The near-miss line is now 0.75 × 0.580 = 0.435 (0.41 during playback),
  lower than before, so more quiet attempts are recorded.
- The id is still `alexa`, so Kiosk Satellite still reports the phrase
  "Alexa" and Wakewright's judges work as before. Wakewright's own
  microWakeWord judge still runs the stock model, so its vote now
  describes stock, not what the tablet ran.
- A collection session raises Fine-tune to +10; by the formula below that
  gives an effective cutoff of 0.644 × 0.70 = 0.45 with this manifest.

## History

All times UTC on 2026-12-06.

| Time     | Change                                                                                                                                                                                                                                                                                                                  | Model and manifest                                                        | Verification                                                                                                                                                     |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Before   | Fleet status of every tablet saved as a snapshot, kept outside any repository.                                                                                                                                                                                                                                          |                                                                           |                                                                                                                                                                  |
| 17:13:10 | **Office only.** The owner asked for an early test of round 2's `E4_pos2` soup on Office, the fleet leader. To keep Kitchen and Bedroom on stock, a temporary fleet profile was made (the owner's usual profile minus the Voice Satellite category) and both were moved onto it. Then the model was uploaded to Office. | `E4_pos2` soup, SHA-256 `60aa649d…fb0c58`; manifest 0.744 / 5 (386 bytes) | Office listed the custom model; neither Kitchen nor Bedroom had one.                                                                                             |
| 17:15:49 | **All three tablets.** Kitchen and Bedroom moved back to the usual profile; the fleet copied the model to both; the temporary profile deleted.                                                                                                                                                                          | same                                                                      | Both followers had the same two files (386 and 55,856 bytes).                                                                                                    |
| 17:52:36 | **Fine-tune aligned.** Kitchen and Bedroom wake word Fine-tune set from +3 to 0 on each tablet (it is not synced), so the one manifest gives effective 0.67 (0.63 in playback) everywhere.                                                                                                                              | no model change                                                           | Previous values recorded: Kitchen +3, Bedroom +3, Office 0.                                                                                                      |
| 20:53:57 | **Swap to the fixed model.** `E5_clean_soup_tau2` with the high-recall manifest uploaded to Office as `alexa.json`, fleet sync triggered, checksums compared on every tablet, then each app restarted.                                                                                                                  | `E5`, SHA-256 `d0b31c3a…eadaf`; manifest 0.644 / 5                        | Same checksums on all three; restarts at 20:54:23 (Bedroom), 20:54:31 (Kitchen), 20:54:40 (Office); each answered its health check again within about 8 seconds. |

Between 17:15:49 and 17:52:36 Kitchen and Bedroom ran `E4` at Fine-tune
+3, an effective cutoff of 0.744 × 0.84 = 0.625 (0.588 in playback). From
17:52:36 to 20:53:57 all three ran `E4` at 0.67. `E4` still had the
cold-start training bug described in [round 2 method](round-2-method.md);
the first deployment was the owner's call before the fix was ready.

## How a model reaches the tablets

Office is the fleet leader. A follower copies the leader's custom models
only if its profile syncs the Voice Satellite category; followers mirror
the leader, including deletions, and compare files by checksum. So:

- **To change every tablet**, upload to the leader only. Followers pick
  the files up at their next sync, or at once with a sync request.
- **To trial a model on one tablet**, first move the other tablets to a
  profile that does not sync Voice Satellite (that is how `E4` was put on
  Office alone), and move them back afterwards.
- **Fine-tune is per tablet** and never synced; set it on each tablet.

The remote administration operations used, by purpose:

| Operation                   | Purpose                                                                                     |
| --------------------------- | ------------------------------------------------------------------------------------------- |
| Log in                      | get a session token (held only for the session)                                             |
| Fleet status                | read each tablet's role, profile and sync state; saved as the "before" snapshot             |
| Profile create and assign   | the temporary profile for the Office-only step, then deleted                                |
| Custom wake model upload    | put `alexa.tflite` and `alexa.json` on the leader as the custom microWakeWord model `alexa` |
| Custom wake models manifest | list each tablet's custom model files with size and checksum, to verify                     |
| Fleet sync now              | make followers sync at once                                                                 |
| Settings patch              | set a tablet's wake word Fine-tune                                                          |
| Restart app                 | reload the wake word engine after overwriting a model                                       |
| Delete custom wake model    | rollback (engine microWakeWord, id `alexa`)                                                 |

The same can be done by hand on the leader under Voice Satellite, Wake
Word, Custom Models.

**Restart after overwriting.** The first upload of a custom `alexa`
switches the engine at once. A later overwrite keeps the same file address,
so the app sees no change and keeps the old model loaded until it
restarts or a wake word setting is toggled. That is why every app was
restarted at the swap from `E4` to `E5`.

## Manifests and cutoff maths

The package (`round2/deploy/E5_clean_soup_tau2/` in the experiment
repository) holds the model and four manifests. They are the stock v2
manifest with only the cutoff changed:

| File                          | Operating point                   | Assumes tablet at            | Scale, normal / playback | `probability_cutoff` | Effective cutoff, normal / playback | SHA-256 (prefix) |
| ----------------------------- | --------------------------------- | ---------------------------- | ------------------------ | -------------------- | ----------------------------------- | ---------------- |
| `alexa.json` (recommended)    | balanced (≤ 1.0 Role 3 FA/h)      | Very sensitive, Fine-tune 0  | 0.90 / 0.85              | 0.722                | 0.650 / 0.614                       | `51b8e1f8`       |
| `alexa_very_plus3.json`       | balanced                          | Very sensitive, Fine-tune +3 | 0.84 / 0.79              | 0.774                | 0.650 / 0.611                       | `a3c556cb`       |
| `alexa_lowfa_very0.json`      | low-FA (≤ 0.5)                    | Very sensitive, Fine-tune 0  | 0.90 / 0.85              | 0.800                | 0.720 / 0.680                       | `2c638aa7`       |
| `alexa_highrecall_very0.json` | high-recall (≤ 1.5); **deployed** | Very sensitive, Fine-tune 0  | 0.90 / 0.85              | 0.644                | 0.580 / 0.547                       | `50e200e4`       |

The deployed manifest, without the stock author and website fields:

```json
{
  "type": "micro",
  "wake_word": "Alexa",
  "model": "alexa.tflite",
  "trained_languages": ["en"],
  "version": 2,
  "micro": {
    "probability_cutoff": 0.644,
    "sliding_window_size": 5,
    "feature_step_size": 10,
    "tensor_arena_size": 22348,
    "minimum_esphome_version": "2024.7.0"
  }
}
```

Effective cutoff = `probability_cutoff` × scale. At Very sensitive the
scale is 0.90 at Fine-tune 0 and falls by 0.02 per step (0.84 at +3,
0.70 at +10), and by a further 0.05 while the kiosk plays audio
([background](background.md#sensitivity-and-cutoff-maths)). Checks:

| Manifest     | × normal scale                 | × playback scale               |
| ------------ | ------------------------------ | ------------------------------ |
| 0.722        | × 0.90 = 0.6498                | × 0.85 = 0.6137                |
| 0.774        | × 0.84 = 0.6502                | × 0.79 = 0.6115                |
| 0.800        | × 0.90 = 0.720                 | × 0.85 = 0.680                 |
| 0.644        | × 0.90 = 0.5796                | × 0.85 = 0.5474                |
| 0.744 (`E4`) | × 0.90 = 0.670; × 0.84 = 0.625 | × 0.85 = 0.632; × 0.79 = 0.588 |

To choose:

- Pick the manifest that matches the tablets' Fine-tune, so the effective
  cutoff is the one evaluated, and upload it renamed to `alexa.json`.
- Each Fine-tune step moves the effective cutoff by 0.02 × the manifest
  cutoff. With this model the slider works: over Fine-tune 0 to +10 at
  manifest 0.9 it moves recall by 7.9 points and Role 3 FA/h from 0.09 to
  1.05.
- If conversational false wakes become a problem, the low-FA manifest
  halves read-speech false accepts (0.26 an hour against 0.46 for balanced,
  0.98 for high-recall, on Role 4B).

## Verification

Before deployment (offline, on the dev VM):

- The model check passes with all four manifests: 0 errors, 0 warnings, 45
  operations, one XNNPACK partition, only `QUANTIZE` outside it, no
  `SPLIT_V`, input `[1,3,40]` int8, output `[1,1]` uint8 with scale 1/256
  and zero point 0, exactly as stock.
- The packaged file is byte-identical to the evaluated one (checked by
  the final reviewer).
- LiteRT replay matches the PyTorch replica to 0 of 255 on every clip.

On the tablets:

- Checksums of both files read back from each tablet and compared.
- Each app restarted and answered its health check again.
- That the patched file loads and runs on the tablets was shown by `E4`,
  which has the same graph, operations and partition, and ran on all three
  tablets for about 3.6 hours, recording real wakes (2.4 hours of it were
  analysed). The dev VM runs LiteRT 2.4.1, the tablets' Kiosk
  Satellite a 1.4.x runtime, so the offline checks are a proxy.

Not verified: the tablets' installed Kiosk Satellite version, and the
model's on-device CPU cost (the graph is identical to stock, so it should
match).

## Rollback

- **Back to stock everywhere:** delete the custom `alexa` model on the
  fleet leader (Voice Satellite, Wake Word, Custom Models, or the delete
  operation with engine microWakeWord and id `alexa`). Followers drop it at
  their next sync. Restart the apps if the bundled model does not reload.
  Fine-tune is now 0 on every tablet; before 17:52 UTC on 2026-12-06
  Kitchen and Bedroom were at +3, so set that back too to restore the
  original state exactly.
- **Back to `E4`:** upload its two files (kept in the experiment
  repository's `deploy/round2-office-test/`, the model file git-ignored) to
  the leader and restart every app.
- **To another `E5` operating point:** upload the other manifest as
  `alexa.json` and restart every app.
- **Undo the Office-only step** (history only): delete the model on
  Office, move the followers back to the usual profile, delete the
  temporary one.
