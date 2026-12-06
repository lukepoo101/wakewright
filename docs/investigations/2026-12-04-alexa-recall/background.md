# Background

The data the investigation started from, how it was labelled, what it can
and cannot show, and the parts of Kiosk Satellite's behaviour that every
later result depends on. Kiosk Satellite details were read from its
source at commit `cb91cc4` (2026-12-04). The tablets' installed version was
never confirmed, so everything here is what that source does.

## The clips

Wakewright had collected 999 clips from the three tablets between
2026-11-08 and 2026-12-04 (27 days), read from Wakewright with GET
requests only. Kiosk Satellite keeps a clip when wake word diagnostics are
on ([how clips are made](../../kiosk-satellite.md)): a 3-second, 16 kHz
mono 16-bit WAV ending at the moment of detection, for each wake and each
near miss.

| Breakdown                      | Counts                                                          |
| ------------------------------ | --------------------------------------------------------------- |
| By tablet                      | Kitchen 489, Office 275, Bedroom 235                            |
| By engine                      | microWakeWord 975, vsWakeWord 24 (Office 20, Kitchen 4)         |
| By wake word                   | "Alexa" 929, "Stop" 70                                          |
| By kind                        | fired 639, near miss 360                                        |
| Collection session             | 24 clips, one session on Office on 2026-11-18, at Fine-tune +10 |
| Recorded during kiosk playback | 310 of the 905 microWakeWord "Alexa" clips                      |

Every clip with recorded settings (977 of 999) was recorded at "Very
sensitive". Fine-tune was +3 on 734
clips, 0 on 219 and +10 on the 24 session clips, so the recorded
thresholds vary: 0.756 and 0.711 (Fine-tune +3, normal and during
playback), 0.81 and 0.765 (Fine-tune 0), 0.63 and 0.585 (+10).

The clips used for metrics are the microWakeWord "Alexa" clips with a
label. Left out: the 70 "Stop" clips (another model, used later as a
safety check), the 24 vsWakeWord clips (scored separately), and 15 clips
whose combined judge score was exactly 0.

| Split   | Yes clips | of which near misses | No clips |
| ------- | --------- | -------------------- | -------- |
| Dev     | 241       | 21                   | 288      |
| Holdout | 114       | 15                   | 247      |

The dev yes count includes 9 clips from the collection session. Dev yes
clips per tablet: Bedroom 43, Kitchen 162, Office 36; holdout: 22, 79, 13.
How the splits were made is in
[round 1 baselines](round-1-baselines.md#dataset-and-splits).

### What the audio is

Kiosk Satellite records from the microphone with Android's own effects
off, picks or mixes channels, runs a software echo canceller (on by
default, active during and shortly after kiosk playback), optional noise
suppression (off by default) and a gain stage, and only then feeds the
wake word engine. The diagnostic clips are taken after all of that, so
they are what the engine hears. Training on them as they are is right;
any new recording for training should go through the same path.

An audit of the clips per tablet ([round 1 baselines](round-1-baselines.md#audio-audit))
found clipping on 8-19% of yes clips (Wakewright's `clipped` flag was false
on all 999), exact-zero gaps in Bedroom clips, Office audio band-limited to
about 3.4 kHz, and the noisiest floor in the Kitchen. These later shaped
the augmentation in round 2.

## Labels

Wakewright judges each clip with several judges and weighs their votes
into an outcome of yes, no or uncertain, with a signed score
([judges](../../judges.md)). On these clips the judges were a cloud
listening judge, two cloud speech-to-text judges, a local speech-to-text
judge (Parakeet), and Wakewright's own openWakeWord and microWakeWord
judges.

How to turn that into training and test labels changed twice in round 1:

1. A plan reviewer argued the labels were circular, because the engines
   under test vote in the combined outcome, and proposed labels from
   speech-to-text only, plus a list of disputed clips for the owner to
   listen to. This was accepted at first.
2. The owner corrected it: the speech-to-text judges are inaccurate on
   these clips and the listening judge is by far the most accurate, so use
   its verdict.
3. The owner's final decision, which holds for both rounds: **use
   Wakewright's combined outcome**. For an uncertain clip use its lean
   (the provisional verdict if it is yes or no, otherwise the sign of the
   score). The owner had checked many of these by ear and never disagreed.
   No custom labels, no second speech recogniser, no list of disputed
   clips, and no request to the owner to relabel anything. Every headline
   result also gets a secondary row that leaves out the clips that were
   uncertain.

46 "Alexa" clips got their label from the lean (an early draft said 61;
corrected after review). Consequences that run through every page:

- The combined outcome includes the stock openWakeWord and microWakeWord
  judges' votes. A clip that stock openWakeWord scores low is more likely
  to come out uncertain, so the "uncertain excluded" row favours
  openWakeWord-like models. Stock openWakeWord's recall rises from 89% to
  92% (dev) and 89% to 95% (holdout) when uncertain clips are left out.
- On the clips where both decided, the combined outcome agreed 100% with
  the listening judge. Wakewright's microWakeWord judge agreed least (74-79%
  with the others), partly because it uses the stock manifest's cutoff of
  0.9 rather than the tablets' 0.756.
- Where the uncertain clips are real "Alexa"s is exactly what the judges
  disagreed on. In both rounds the trained models' remaining losses sat in
  those clips.

## Selection bias

A clip exists only when the tablet's own model scored at least 75% of its
cutoff (a near miss) or crossed it (a wake). That line moves with the
setting: 0.567 at Fine-tune +3, 0.608 at Fine-tune 0, lower again during
playback. This has four consequences, stated at the top of every report:

- **Recall is measured on recorded yes clips only.** An "Alexa" that
  scored below the line left no trace, so no absolute miss rate can be
  computed from these clips.
- **Rejection is measured on hard cases.** The no clips are sounds that
  already fooled or nearly fooled stock microWakeWord. Rejection on them is
  not a false-accept rate, and any model other than stock looks good on
  them by construction.
- **False wakes per tablet-day are undercounted** at effective cutoffs
  below about 0.61, close to the capture line; those projections are lower
  bounds.
- **Engines cannot be compared fairly.** microWakeWord selected every clip.
  Another engine's own confusers and misses were never recorded.

The whole recall gain available on these clips is therefore the near
misses that were judged yes: 21 in dev and 15 in the holdout, plus the 9
session clips in dev. The public-audio false-accept rate is the only
false-accept measure that does not depend on stock's selection.

To measure true miss rates, "Alexa" would need recording without the
gate, or collection sessions at Fine-tune +10 where wakes fail. Both the
research survey and the plan reviewer recommended this. The owner
declined extra collection sessions, so it was never done.

## How Kiosk Satellite runs wake word engines

A tablet runs one engine at a time, set per fleet profile. Two "wake word
slots" let it run two models **of the same engine** together; the first to
fire wins.

| Engine        | Front end                                                                                       | Score                                          | Firing rule                                                                                                                                                                                              | Cooldown |
| ------------- | ----------------------------------------------------------------------------------------------- | ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| microWakeWord | stateful micro front end, 40 channels, 10 ms steps; one inference per 30 ms for the stock model | mean of the last `sliding_window_size` outputs | fires at once if the mean is at least cutoff + 0.03; otherwise needs a second sighting within 750 ms (in effect two in a row above the cutoff). The first 100 feature frames (33 inferences) are ignored | 2 s      |
| openWakeWord  | mel model, a frozen speech embedding, last 16 embeddings                                        | raw classifier output, one per 80 ms           | fires at once at max(cutoff + 0.25, 0.80); otherwise two frames in a row above the cutoff                                                                                                                | 2 s      |
| vsWakeWord    | 40-band mel over a 1.3 s window                                                                 | mean logit over a phoneme (CTC) match          | a set number of consecutive hits, or a high-confidence bypass                                                                                                                                            |          |

Audio arrives in 1,280-sample (80 ms) chunks. A saved clip ends on that
chunk grid, so offline replay starts at sample 640; vsWakeWord replays
bit-exactly only at that offset, which confirmed it.

### Sensitivity and cutoff maths

For microWakeWord (and vsWakeWord) the tablet multiplies the manifest's
`probability_cutoff` by a scale:

- The level sets the base scale: Slightly sensitive 1.10, Moderately 1.00,
  Very sensitive 0.90.
- Fine-tune runs from -10 to +10; each step towards sensitive takes 0.02
  off the scale. At Very sensitive the scale is 0.90 at Fine-tune 0, 0.84
  at +3 and 0.70 at +10.
- While the kiosk plays audio the scale drops by a further 0.05 (0.85 at
  Very sensitive and Fine-tune 0; 0.79 at +3).
- The result is clamped to 0.10-0.99. Above 0.97 the immediate trigger
  (cutoff + 0.03) can no longer fire, so only the two-in-a-row path does.
- Kiosk Satellite accepts a `probability_cutoff` above 1.0 (it only checks
  the field exists); ESPHome would not.

So effective cutoff = `probability_cutoff` × scale. For the stock manifest
(0.9) at Very sensitive:

| Fine-tune | 0     | +1    | +2    | +3    | +4    | +5    | +6    | +7    | +8    | +9    | +10   |
| --------- | ----- | ----- | ----- | ----- | ----- | ----- | ----- | ----- | ----- | ----- | ----- |
| Normal    | 0.810 | 0.792 | 0.774 | 0.756 | 0.738 | 0.720 | 0.702 | 0.684 | 0.666 | 0.648 | 0.630 |
| Playback  | 0.765 | 0.747 | 0.729 | 0.711 | 0.693 | 0.675 | 0.657 | 0.639 | 0.621 | 0.603 | 0.585 |

openWakeWord models have no manifest: the cutoff is 0.5 shifted by the
level (+0.10, 0, -0.10) and by 0.01 per Fine-tune step, so at Very
sensitive it runs from 0.40 (Fine-tune 0) to 0.30 (+10), 0.05 lower during
playback. The full reachable range is 0.30 to 0.70.

### The stock models

| Engine        | File                                                                                                     | Notes                                                                                                                                                                                                                                                |
| ------------- | -------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| microWakeWord | `alexa.tflite`, 55,856 bytes, SHA-256 `9011a8155b04de858c48038529235cbc0e42e9fca05a55bf588cb80a653a723b` | identical to the published v2 model in `esphome/micro-wake-word-models`; Apache-2.0. Manifest: cutoff 0.9, window 5. Input `[1,3,40]` int8, output `[1,1]` uint8. Only the quantised file is published: no weights or checkpoints to fine-tune from. |
| openWakeWord  | `alexa.onnx`                                                                                             | a classifier over the frozen embedding, three dense layers of 128 units; differs byte for byte from the upstream release                                                                                                                             |
| vsWakeWord    | `alexa.onnx` and manifest                                                                                | no public trainer; licensed CC BY-NC-ND 4.0                                                                                                                                                                                                          |

## Custom models

A custom model is uploaded through Kiosk Satellite's settings or remote
admin page. The app decides which engine a file belongs to from its
content, not a folder: a `.json` with a `micro` section is a
microWakeWord manifest, a vsWakeWord manifest names its format, and an
`.onnx` with no manifest is an openWakeWord classifier. Checks on upload:
for microWakeWord, the manifest parses and the `.tflite` loads; for
openWakeWord, the model runs on a float `[1,16,96]` input with ONNX
Runtime 1.15. Passing these checks says nothing about detection quality.

Three behaviours mattered for deployment:

- **The file name is the model id, and the id `alexa` replaces the
  built-in model.** The first upload switches at once, because the model's
  address changes from a bundled asset to a file.
- **Overwriting a custom model is not picked up until the app restarts**
  (or a wake word setting is toggled). The new file keeps the same address,
  so the app sees no configuration change and keeps the old model loaded.
- **Fleet sync copies custom models.** The fleet leader passes its custom
  models to every follower whose profile syncs the Voice Satellite
  category; followers mirror the leader, including deletions, and compare
  files by checksum. Fine-tune is per tablet and is not synced.

### Why the id must stay `alexa`

The wake word phrase Kiosk Satellite reports comes from the model. A second
model with another id (for example `alexa_custom`) reports a different
phrase ("Alexa Custom"), even if its manifest says "Alexa", because the app
renames a duplicate phrase after the file. Wakewright then judges its
clips against the wrong phrase: speech-to-text judges look for every word
of "alexa custom", the listening judge asks about "Alexa Custom", and the
openWakeWord and microWakeWord judges have no model for it and abstain. True
wakes would be judged no. This is why every deployable model in this
investigation replaced `alexa`, and why the two-slot options measured in
round 1 were never deployable with Wakewright as it is.

## Options the research survey found

Before any work, a survey of public trainers and tools (sources only;
nothing run) set out the routes. Its main points:

- No engine's shipped "Alexa" model can be fine-tuned with official tools.
  For microWakeWord only the quantised file exists, so the supported route
  is a retrain from scratch with real clips mixed in (the upstream
  `OHF-Voice/micro-wake-word` trainer at `4665173c`, or a community
  trainer). Round 2 later found an unsupported way to fine-tune it
  ([round 2 method](round-2-method.md)).
- openWakeWord trains only a small classifier on a frozen embedding, so
  real clips are easy to add; its verifier models are pickles Kiosk
  Satellite cannot load.
- vsWakeWord's trainer is private.
- Try settings first: sensitivity, Fine-tune and the manifest cutoff, all
  free to change.
- Set aside test clips by whole day before training; household negatives
  (about 27 minutes of judged-no audio) are far too short to measure false
  accepts per hour.

| Route                                               | Deployable on Kiosk Satellite    | Main risk                        | What happened                                    |
| --------------------------------------------------- | -------------------------------- | -------------------------------- | ------------------------------------------------ |
| Sensitivity and Fine-tune                           | yes                              | more false accepts               | measured in round 1                              |
| Custom manifest on the stock model (cutoff, window) | yes                              | limited gain, more false accepts | round 1 recommendation                           |
| microWakeWord retrain from scratch with real clips  | yes                              | may not beat the stock model     | round 1 Track C; did not beat it                 |
| openWakeWord classifier with real clips             | yes                              | ceiling of the frozen embedding  | round 1 Track B; did not beat it                 |
| Fine-tune the published microWakeWord model         | "no supported route"             | weights unavailable              | round 2, by patching the file in place; deployed |
| openWakeWord verifier                               | no (pickle)                      |                                  | not tried                                        |
| vsWakeWord training                                 | no (trainer private)             |                                  | not possible                                     |
| vsWakeWord manifest edits (gates, phoneme targets)  | format accepted, effect untested | NoDerivatives licence            | not tried                                        |
| Two same-engine slots, stock OR custom              | yes on the tablet                | false accepts add up             | measured in round 1; breaks Wakewright judging   |
| Mixing engines across slots                         | no (one engine per tablet)       |                                  | ruled out                                        |
