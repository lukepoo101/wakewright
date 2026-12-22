# Round 1: training tracks

Two training tracks ran in parallel after the
[baselines](round-1-baselines.md), each with the condition that it must
beat the zero-training settings change to be recommended. Neither did.

- **Track B** trained a new openWakeWord classifier on the tablets' clips,
  on the dev VM's CPUs.
- **Track C** retrained microWakeWord from scratch, with real clips mixed
  in, on the GPU PC.

The plan reviewer wanted Track C dropped: about 250 real positives are
well under 1% of the tens of thousands of clips a retrain needs, and with
no float checkpoint it is a retrain from scratch. The orchestrator kept it
because the owner wanted to see how far training could go and had offered
the GPU, and because microWakeWord is the only engine whose cutoff can be
set freely in a manifest. That was the one review recommendation
overruled in round 1, with the stated condition above.

## Shared footing

- **Replay against replay.** A trained model has no recorded tablet
  scores, so it is compared with the stock model replayed the same way:
  84.2% dev and 84.8% holdout at the current setting, not the tablets'
  91% and 87%.
- **Baselines to beat** (replay, same code):

| Baseline                                                                | Dev recall (OOF) | Holdout recall | Public FA/h |
| ----------------------------------------------------------------------- | ---------------- | -------------- | ----------- |
| Stock microWakeWord now (0.756 / 5)                                     | 84.2%            | 84.8%          | 0.89        |
| Stock, Fine-tune +10 (0.63 / 5)                                         | 95.2%            | 95.3%          | 1.56        |
| Stock, round 1 manifest 0.714 (0.60 / 5)                                | 96.0%            | 96.5%          | 1.56        |
| Stock, best manifest on Track C's 0.01 grid (0.64 / 1; manifest 0.7619) | 98.1%            | 98.2%          | 2.00        |
| Stock openWakeWord at 0.35                                              | 88%              | 89%            | 1.11        |

- **Biased household measures.** The household false-wake projection
  favours any retrained model by construction (5-30 times better than
  stock for Track C's models), because the no clips are stock's confusers.
  Public FA/h is the only fair false-accept measure.
- **Small numbers.** 241 dev yes clips fall in 156 time groups; the 114
  holdout yes clips in 86 groups, only 13 from Office.

## Track B: an openWakeWord classifier

### Method

- **Features.** Embeddings computed exactly as the tablet does (the
  harness's openWakeWord front end, including the noise pre-warm). The
  stock classifier scored on these features matches the harness's
  streaming replay exactly.
- **Model.** The stock architecture (1,536 → 128 → 128 → 1, ReLU,
  sigmoid), trained in PyTorch on CPU, either from scratch or warm-started
  from the bundled classifier.
- **Data.** Real positives: judged-yes dev clips, 60 augmentations each
  (up to 1.2 s of tablet background after the word, start drops, room
  impulse responses, tablet noise at 5-25 dB SNR, ±6 dB gain with
  clipping). 42,000 synthetic "Alexa" clips from Track C's text-to-speech
  run, placed in tablet background. Real hard negatives: judged-no dev
  clips, 12 augmentations each. General negatives: openWakeWord's
  precomputed ACAV100M features (24 evenly spread slices, about 440 hours),
  of which the hardest quarter in each batch counts in the loss, scaled by
  a general-negative weight (`w_gen` in the code; 3, 20 or 50 below).
  Backgrounds came only from the same fold as the clip they augmented, so
  holding out a fold removed all its audio. The 24 vsWakeWord dev clips
  were also used for training (all in fold 0, so no leakage).
- **Loss.** The word's position in a real clip is unknown, so a
  multiple-instance loss mirrors the tablet's gate: clip score = max over
  time of min(z(t), z(t+1)), two frames in a row.
- **Cross-validation.** One model per held-out dev fold, scored out of
  fold; the candidate for the holdout trained on all four folds.
- **Calibration.** A custom openWakeWord model has no manifest, so its
  cutoff can only move between 0.30 and 0.40 at Very sensitive. Each model
  was calibrated with a shift in its last layer, set by a label-free rule:
  the false accepts per hour on openWakeWord's 10.7-hour validation feature
  stream equal a target at cutoff 0.35. The target (5, 10 or 20 per hour)
  was the only knob.

### Variants (dev, out of fold, cutoff 0.35)

Each cell is recall / rejection on 241 yes and 288 no clips. "val N/h"
means calibrated to N false accepts per hour on the validation stream.

| Variant                                                                       | Raw output (no shift)                 | val 2/h   | val 5/h   | val 10/h  |
| ----------------------------------------------------------------------------- | ------------------------------------- | --------- | --------- | --------- |
| Stock classifier, re-biased only (no training)                                | 88% / 94% (val 2/h)                   | 87% / 95% | 93% / 87% | 95% / 80% |
| Scratch, hard negatives, general-negative weight 3                            | 97% / 84% (val 70/h)                  | 88% / 98% | 91% / 96% | 94% / 93% |
| Scratch, hard negatives, general-negative weight 20                           | 96% / 87% (val 44/h)                  | 87% / 98% | 93% / 96% | 94% / 93% |
| **Scratch, hard negatives, general-negative weight 50, 6,000 steps (chosen)** | 98% / 86% (val 49/h)                  | 87% / 98% | 93% / 96% | 95% / 93% |
| Scratch, hard-negative weight 0.3                                             | 98% / 84% (val 45/h)                  | 85% / 99% | 91% / 95% | 95% / 93% |
| Warm-start, hard negatives, general-negative weight 3                         | 97% / 87% (val 44/h)                  | 71% / 98% | 87% / 97% | 91% / 95% |
| Warm-start, hard negatives, general-negative weight 20                        | 95% / 89% (val 25/h)                  | 76% / 98% | 89% / 97% | 93% / 93% |
| Scratch, **no** real hard negatives                                           | 100% / 12% (val 114/h)                | 99% / 23% | 99% / 22% | 99% / 21% |
| Warm-start, **no** real hard negatives                                        | 100% / 7% (val 78/h)                  | 95% / 48% | 98% / 35% | 98% / 27% |
| Scratch, **no** synthetic positives                                           | did not learn (loss stayed at chance) |           |           |           |

What this showed:

- Uncalibrated, every trained model is badly overconfident on general
  audio (25-114 false accepts an hour). Calibration is not optional.
- At equal general-audio false accepts, training buys rejection of
  household confusers, not recall (at 10/h: 95% / 93% trained against 95% /
  80% for the re-biased stock classifier).
- Warm-starting from stock was worse than scratch at strict calibrations,
  and was dropped.
- Without real hard negatives the model learns "household audio means
  Alexa" (99% recall, 21-48% rejection).
- Without synthetic positives nothing is learned: about 200 real clips
  with unknown word position are too few. (The calibrator's shifts there
  were +9.7 to +12.9; an earlier claim that it hit its +20 bound was wrong.)

### The logit-scale problem

Scratch-trained classifiers had logits about 2.5 times wider than stock's
(the reviewer measured about 3 times). At the tablet's reachable cutoffs
(0.30-0.40) that made two things fail:

- **The Fine-tune slider did nothing**: the 5/h file gives 89% holdout
  recall and 1.78 FA/h at every cutoff from 0.25 to 0.60.
- **Wakewright would capture almost no near misses**, because the band
  from 75% of the cutoff to the cutoff is a sliver of the logit range.

The fix was a **temperature** at export: divide the last layer by τ = 3
before the shift. Recall at the same calibration is unchanged within a
clip, and the slider and near-miss band work again:

| Dev OOF, calibration 5/h | Public FA/h at 0.30 / 0.35 / 0.40 | Near misses captured at 0.35, yes / no |
| ------------------------ | --------------------------------- | -------------------------------------- |
| τ = 1                    | 1.61 / 1.61 / 1.39                | 7 of 18 / 8 of 276                     |
| τ = 3                    | 2.11 / 1.56 / 1.17                | 9 of 17 / 11 of 276                    |

Weight decay during training would be the cleaner fix; it was not tried
because the track was a negative result. The τ = 3 files were not run on
the holdout.

### Results

Dev out of fold (241 yes, 288 no); FA/h is the mean over the four fold
models, range in brackets. "Clear only" is recall / rejection without
uncertain clips.

| Setting                                  | Recall       | Clear only | Fired kept of 211 | Near misses of 21 | Rejection | False wakes per tablet-day | Public FA/h      | Bedroom / Kitchen / Office |
| ---------------------------------------- | ------------ | ---------- | ----------------- | ----------------- | --------- | -------------------------- | ---------------- | -------------------------- |
| Stock microWakeWord now                  | 84% (80-88)  | 85% / 51%  | 189.0             | 5.7               | 51%       | 3.66                       | 0.89             | 88 / 82 / 89%              |
| Stock microWakeWord, Very +10            | 95% (93-97)  | 95% / 25%  | 204.7             | 15.7              | 25%       | 5.54                       | 1.56             | 95 / 94 / 98%              |
| Manifest 0.714 / 5                       | 96% (94-98)  | 96% / 20%  | 206.0             | 16.3              | 20%       | 5.95                       | 1.56             | 95 / 95 / 99%              |
| Stock openWakeWord 0.25 (not reachable)  | 89% (85-93)  | 92% / 93%  | 193               | 17                | 92%       | 0.61                       | 1.56             | 95 / 90 / 81%              |
| Stock openWakeWord 0.30                  | 89% (84-93)  | 92% / 94%  | 192               | 17                | 93%       | 0.53                       | 1.11             | 95 / 89 / 81%              |
| Stock openWakeWord 0.35                  | 88% (84-92)  | 91% / 95%  | 191               | 17                | 94%       | 0.48                       | 1.11             | 95 / 88 / 81%              |
| Stock openWakeWord 0.40                  | 87% (81-91)  | 89% / 95%  | 189               | 16                | 94%       | 0.43                       | 1.11             | 95 / 86 / 78%              |
| Stock classifier re-biased (5/h), 0.35   | 93% (90-96)  | 96% / 88%  | 200               | 19                | 87%       | 0.93                       | 2.44             | 100 / 93 / 86%             |
| Candidate 5/h, 0.35                      | 93% (88-96)  | 96% / 97%  | 202               | 17                | 96%       | 0.29                       | 1.61 (1.33-2.22) | 98 / 95 / 75%              |
| Candidate 5/h, τ = 3, 0.35               | 93% (88-97)  | 96% / 97%  | 203               | 17                | 96%       | 0.27                       | 1.56 (0.89-1.78) | 98 / 95 / 78%              |
| Candidate 10/h, 0.35                     | 95% (91-99)  | 98% / 94%  | 208               | 17                | 93%       | 0.45                       | 3.39 (2.67-3.78) | 100 / 97 / 83%             |
| Candidate 20/h, 0.35                     | 97% (93-99)  | 99% / 93%  | 210               | 17                | 91%       | 0.56                       | 7.06 (5.33-9.11) | 100 / 98 / 89%             |
| Two slots: stock OR candidate 5/h, 0.35  | 96% (92-99)  | 98% / 93%  | 209               | 18                | 92%       | 0.59                       | 2.67             | 100 / 98 / 86%             |
| Two slots: stock OR candidate 20/h, 0.35 | 97% (94-100) | 99% / 89%  | 210               | 18                | 88%       | 0.80                       | 7.83             | 100 / 98 / 89%             |

Public FA/h by stream (dev, cutoff 0.35; each stream is 1-1.5 hours, so
one event is about 0.7-1 per hour):

| Setting                          | Speech | TV-like   | Music | Noise | All  |
| -------------------------------- | ------ | --------- | ----- | ----- | ---- |
| Stock microWakeWord now          | 0.67   | 1.00      | 1.00  | 1.00  | 0.89 |
| Manifest 0.714 / 5               | 0.67   | 3.00      | 2.00  | 1.00  | 1.56 |
| Stock openWakeWord 0.35          | 0.00   | 2.00      | 0.00  | 3.00  | 1.11 |
| Stock classifier re-biased (5/h) | 0.00   | 4.00      | 0.00  | 7.00  | 2.44 |
| Candidate 5/h (τ = 1)            | 1.50   | 3.00      | 0.00  | 2.00  | 1.61 |
| Candidate 5/h (τ = 3)            | 1.33   | 3.25      | 0.00  | 1.75  | 1.56 |
| Candidate 10/h                   | 3.00   | 6.50      | 1.00  | 3.25  | 3.39 |
| Candidate 20/h                   | 4.83   | **17.25** | 2.00  | 5.25  | 7.06 |

Locked holdout (114 yes, 247 no). The settings were pre-registered before
the holdout was run (5/h, the phase 1 rule's choice, and 20/h, maximum
recall), each run once, with the τ = 1 files:

| Setting                                 | Recall          | Clear only | Fired kept of 99 | Near misses of 15 | Rejection | False wakes per tablet-day | Public FA/h | Bedroom / Kitchen / Office |
| --------------------------------------- | --------------- | ---------- | ---------------- | ----------------- | --------- | -------------------------- | ----------- | -------------------------- |
| Stock microWakeWord now                 | 85% (80-89)     | 85% / 56%  | 92.7             | 4.0               | 56%       | 5.44                       | 0.89        | 83 / 83 / 97%              |
| Stock microWakeWord, Very +10           | 95% (93-98)     | 95% / 26%  | 98.0             | 10.7              | 26%       | 9.18                       | 1.56        | 97 / 94 / 100%             |
| **Manifest 0.714 / 5**                  | **96% (94-99)** | 96% / 20%  | 98.7             | 11.3              | 20%       | 9.91                       | 1.56        | 98 / 95 / 100%             |
| Stock openWakeWord 0.25 (not reachable) | 90% (85-96)     | 96% / 92%  | 90               | 13                | 92%       | 0.95                       | 1.56        | 95 / 94 / 62%              |
| Stock openWakeWord 0.30                 | 89% (83-94)     | 95% / 94%  | 89               | 12                | 94%       | 0.80                       | 1.11        | 91 / 92 / 62%              |
| Stock openWakeWord 0.40                 | 88% (82-93)     | 94% / 95%  | 89               | 11                | 95%       | 0.65                       | 1.11        | 91 / 91 / 62%              |
| Candidate 5/h, 0.30-0.40                | 89% (84-95)     | 96% / 98%  | 89               | 13                | 98%       | 0.20-0.25                  | 1.78        | 95 / 94 / 54%              |
| Candidate 20/h, 0.30-0.40               | 92% (87-97)     | 98% / 94%  | 92               | 13                | 94%       | 0.70                       | 5.56-5.78   | 95 / 95 / 69%              |
| Two slots: stock OR candidate 5/h       | 93% (88-97)     | 99% / 92%  | 91               | **15**            | 92%       | 0.95                       | 2.67        | 100 / 96 / 62%             |
| Two slots: stock OR candidate 20/h      | 95% (90-98)     | 100% / 89% | 93               | **15**            | 89%       | 1.31                       | 6.44        | 100 / 97 / 69%             |

### Verdict

Nothing in Track B beat the manifest change on recall, and switching the
tablets' engine to openWakeWord was not recommended.

- **Training did not improve recall.** Re-biasing the stock classifier with
  no training reaches the same 93% dev recall as the 5/h candidate and
  recovers more near misses (19 of 21 against 17). Stock openWakeWord at
  0.25 matches the candidate on the holdout (90% at 1.56 FA/h against 89%
  at 1.78). What training bought was rejection of microWakeWord's
  confusers (96% against 87%) and fewer public false accepts at that recall.
- **It does not hold up on the holdout week.** 97% dev against 92% holdout
  at 20/h, from fired clips (92 of 99 kept) and Office (54-69% on 13
  clips). The manifest change has no such gap (96% / 96%).
- **It loses on the fair false-accept measure.** At matched recall
  (96-97%) the candidate needs 20/h calibration: 7.1 public FA/h against
  1.56, mostly on TV-like audio. Its household false-wake figure looks far
  better, but that figure is biased in its favour.
- **The "clear only" row is circular.** Leaving out uncertain clips lifts
  every openWakeWord setting by 6-7 points, and the 20/h candidate edges
  above the manifest change (98% against 96%, overlapping intervals). But
  most openWakeWord misses are uncertain clips, and the combined judge that
  makes them uncertain includes a stock openWakeWord vote. The verdict
  stands on all labels.
- **Two slots recover every holdout near miss** (15 of 15) but trail the
  manifest change overall and cannot be used with Wakewright.

Switching engines would also change the data loop (near misses would be
selected by openWakeWord, not microWakeWord), and with τ = 1 almost nothing
would be captured. A fair engine comparison needs data microWakeWord did
not select; the owner declined extra collection sessions.

The exported files are single-file ONNX with the bundled model's graph
(opset 12, IR 7, 853,944 bytes), checked in ONNX Runtime 1.15.1, the
version Kiosk Satellite bundles (Linux wheel only, not the Android
library). None was loaded on a tablet.

### What Track B's review changed

All eight findings were accepted; the verdict did not change.

| #   | Finding                                                                                                                                                                 | What changed                                                                               |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| 1   | A second slot breaks Wakewright's judging and multi-tablet arbitration, not merely "unchecked".                                                                         | Stated as not usable; two-slot rows marked comparison only.                                |
| 2   | Logits about 3 times too wide kill the slider and near-miss capture; the report had said the slider behaved sensibly.                                                   | Measured, fixed with τ = 3 at export, dev re-evaluated.                                    |
| 3   | Wrong upload path, missing reload-on-overwrite and fleet-sync caveats.                                                                                                  | Corrected against Kiosk Satellite's source and docs.                                       |
| 4   | The owner's required "uncertain excluded" rows were missing, hiding a 6-7 point shift.                                                                                  | Added, with the circularity caveat.                                                        |
| 5   | Stock openWakeWord was not compared at matched false accepts; re-biasing it matches the candidate.                                                                      | Re-biased stock and stock at 0.25 added; training's effect restated as confuser rejection. |
| 6   | Aggregate FA/h hid TV-like spikes; fold-by-tablet confounding and small numbers understated.                                                                            | Per-stream table, fold counts and group counts added.                                      |
| 7   | Reproducibility errors: a row taken from the wrong cutoff, a claimed check that was not run, a per-day projection with the wrong tablet-days, a wrong calibrator bound. | Row regenerated; claims corrected; projection uses the harness's code.                     |
| 8   | The 24 vsWakeWord clips were used in training.                                                                                                                          | Documented; no leakage (all in fold 0).                                                    |

## Track C: microWakeWord retrained from scratch

### Environment

A new Ubuntu 24.04 distribution under WSL2 on the GPU PC (RTX 3080 Ti,
12 GB, about 4 GB used by the desktop; NVIDIA driver 616.92), with the
owner's approval. Nothing else on Windows was changed; no Linux GPU driver
was installed inside WSL.

- Trainer: upstream `OHF-Voice/micro-wake-word` at `4665173`. The survey's
  community alternative, wakesmith, is under a non-commercial licence, and
  round 1 recorded that its network behaviour would have to be checked
  before giving it real clips; the upstream trainer was used. Track C's
  feature builder was nevertheless adapted from wakesmith's code, so it is
  not published ([code](code/README.md#what-is-not-published-and-why)).
  Python 3.12, TensorFlow 2.21.0 with CUDA wheels, Keras 3.16, NumPy 2.5.
  TensorFlow could not find `libcusolver` from the pip wheels until every
  `nvidia/*/lib` directory was added to `LD_LIBRARY_PATH`.
- Text to speech: `rhasspy/piper-sample-generator` at `2971426` from git
  (the PyPI wheel lacks `piper_train`), PyTorch 2.11 with CUDA 12.8.
- Wrapper changes, upstream files unchanged: a seed for TensorFlow, NumPy
  and Python (batch order is still not seeded: worker processes draw their
  own random state); a 5 GB GPU memory cap per process so two trainers
  share the card; training batches built in 6 worker processes (upstream
  uses one thread, which was the bottleneck).
- WSL stops a distribution about 20 seconds after its last client exits,
  which killed background jobs; a detached `sleep infinity` session kept
  it up.
- 20,000 steps took 35-46 minutes per pair of models, two at a time;
  three at once ran out of the distribution's 31 GB of RAM.

### Data

- **Real clips:** the labelled dev-fold "Alexa" clips only, 258 yes and
  295 no (both engines). Holdout clips never left the dev VM. Copied to the
  GPU PC over SSH and nowhere else.
- **Crop:** each real clip cut to end at the stock model's peak, because
  the trainer keeps a clip's end and the word must sit where synthetic
  clips have it. Four fired yes clips peaked just after the first second
  and keep only 1.0-1.2 s; left as is.
- **Synthetic positives:** 42,000 "Alexa" clips from two LibriTTS
  generators, 6 punctuations, 800 speakers; the stock model detects all of
  a sample.
- **Synthetic sound-alikes:** 30 phrases × 1,000 clips. The closest five
  (and one containing the wake word) were dropped so the model would not
  learn to reject loosely said "Alexa"s. A **filtered** set also dropped
  every clip the stock model accepts (19,774 of 30,000); an **all** set kept
  them (24,000), added after the first model false-fired on "-lek-" words.
- **Downloads** (about 9 GB of archives, 57 GB unpacked with features):

| What                                                                  | Source                                                | Licence                     |
| --------------------------------------------------------------------- | ----------------------------------------------------- | --------------------------- |
| Negative features: speech, no speech, dinner party (and its eval set) | `kahrendt/microwakeword` dataset, revision `0da95f94` | CC BY-NC 4.0                |
| 270 room impulse responses                                            | `davidscripka/MIT_environmental_impulse_responses`    | unknown                     |
| 4,000 background clips                                                | `agkphysics/AudioSet`, balanced train shards 00-07    | CC BY 4.0 (card)            |
| Text-to-speech generators                                             | piper-sample-generator releases v1.0.0 and v2.0.0     | MIT; LibriTTS(-R) CC BY 4.0 |

None of round 1's false-accept audio was used for training. The
precomputed no-speech features include FMA and FSD50K material, which may
share sources with round 1's music and noise streams; precomputed
features cannot be filtered.

### Recipes

All from scratch, 20,000 steps, batch 128, constant learning rate 0.001,
negative class weight 20, SpecAugment, 1.5 s windows, the upstream
notebook's `mixednet` architecture exported as a streaming int8 `.tflite`
with the stock model's input and output types. The trainer keeps the best
checkpoint by its own validation score (synthetic clips plus ambient
audio). Each real-clip configuration trained four fold models plus one on
all dev folds; 39 models in all.

| Configuration  | Real positives | Real no clips | Sound-alikes | General speech weight | Seeds   |
| -------------- | -------------- | ------------- | ------------ | --------------------- | ------- |
| `synth`        | -              | -             | filtered     | 10                    | 1, 2    |
| `synthnegall`  | -              | -             | all          | 10                    | 1, 2    |
| `pos`          | yes            | -             | filtered     | 10                    | 1, 2    |
| `posneg`       | yes            | yes           | filtered     | 10                    | 1       |
| `posnegnegall` | yes            | yes           | all          | 10                    | 1       |
| `pnnasp20`     | yes            | yes           | all          | 20                    | 1, 2, 3 |

Planned but not run, to spend GPU time on extra seeds: a heavier real-clip
weight, light augmentation of real clips, the stock model's kernel sizes,
a second seed of `posnegnegall`.

### Evaluation

The corrected harness, replay only, out of fold on dev, sweeping effective
cutoffs 0.30-0.99 and windows 1, 2, 3, 5 and 8. Most real-clip choices land
at 0.97-0.99, the top of what a tablet can express. The rule, the same for
stock and candidates and applied on dev only: maximise recall with public
FA/h at most 2.0 and false wakes at most 7.3 per tablet-day (twice stock's
replayed rate; it never binds). A holdout plan was committed before any
model was scored on the holdout: every configuration and seed scored once
at its dev-chosen setting, using the all-folds model; a configuration
qualifies only if its seeds beat tuned stock; "a single good seed does not
qualify".

### The evaluation bug

The first Track C report said one configuration (`pnnasp20` seed 1) beat
tuned stock on dev (98.8%) but did not repeat, and that seeds of one
recipe differed by up to 17 points. Both were artefacts.

The evaluator scored dev recall with the four fold models but took dev
public FA/h from the separately trained all-folds model. Those are
different training runs with different false-accept behaviour: at
`pnnasp20` seed 1's chosen setting the four fold models ran 8.9, 17.8, 11.6
and 8.2 FA/h (mean 11.6) while the all-folds model ran 1.1. The rule was
choosing settings that looked within budget but were not, for the models
that produced the recall. The independent reviewer caught it by
re-deriving FA/h from the fold models and comparing with the harness's own
out-of-fold code path; the author, the harness and the tests had not.

| Item                          | Before the fix                   | After                                |
| ----------------------------- | -------------------------------- | ------------------------------------ |
| `pnnasp20` seed 1, dev recall | 98.8% (true fold-mean FA/h 11.6) | 95.4% at 1.78 FA/h; never beat stock |
| `pnnasp20` seed 2, dev recall | about 69%                        | 95.9%                                |
| `pos` seed 2                  | 80.5%                            | 98.9%                                |
| `posneg` seed 1               | 78.1%                            | 95.2%                                |
| Seed spread, `pnnasp20`       | 29.4 points                      | 1.3 points                           |
| Seed spread, `pos`            | 17.0 points                      | 1.1 points                           |

The fix takes dev FA/h as the mean over the fold models; the deployable
all-folds model keeps the dev-chosen window and takes the most lenient
cutoff at which its own public FA/h is at most 2.0. Every table was
regenerated and the holdout scored a second time, with settings
re-selected on dev only. Both looks are reported; nothing was chosen from
holdout results.

### Results after the fix

Dev, out of fold, at each model's rule-chosen setting:

| Model                         | Cutoff / window | Recall (95% CI)   | Clear only | Fired kept of 211 | Near misses of 21 | Rejection | False wakes per tablet-day | Public FA/h |
| ----------------------------- | --------------- | ----------------- | ---------- | ----------------- | ----------------- | --------- | -------------------------- | ----------- |
| Stock, best manifest (replay) | 0.64 / 1        | 98.1% (96.8-99.1) | 98.3%      | 210.3             | 17.0              | 14.4%     | 6.36                       | 2.00        |
| `synth` seed 1                | 0.96 / 1        | 80.8% (75.7-85.3) | 82.3%      | 179.7             | 9.0               | 88.3%     | 0.85                       | 2.00        |
| `synth` seed 2                | 0.97 / 2        | 88.4% (84.5-92.5) | 91.2%      | 191.3             | 15.3              | 88.2%     | 0.82                       | 2.00        |
| `synthnegall` seed 1          | 0.91 / 1        | 86.4% (82.2-90.2) | 88.7%      | 186.0             | 14.3              | 88.5%     | 0.77                       | 1.78        |
| `synthnegall` seed 2          | 0.98 / 1        | 72.1% (66.3-78.0) | 77.2%      | 160.7             | 9.0               | 95.3%     | 0.33                       | 2.00        |
| `pos` seed 1                  | 0.99 / 3        | 97.8% (96.0-99.4) | 99.2%      | 209.7             | 18.0              | 87.2%     | 0.83                       | 1.72        |
| `pos` seed 2                  | 0.99 / 1        | 98.9% (97.7-99.7) | 99.4%      | 210.7             | 19.0              | 80.6%     | 1.33                       | 1.89        |
| `posneg` seed 1               | 0.99 / 2        | 95.2% (92.8-97.5) | 97.7%      | 203.7             | 18.0              | 94.1%     | 0.35                       | 1.94        |
| `posnegnegall` seed 1         | 0.99 / 1        | 92.8% (89.7-95.7) | 95.7%      | 197.3             | 18.7              | 97.0%     | 0.20                       | 1.11        |
| `pnnasp20` seed 1             | 0.99 / 1        | 95.4% (92.7-97.9) | 97.7%      | 205.7             | 18.0              | 94.1%     | 0.39                       | 1.78        |
| `pnnasp20` seed 2             | 0.97 / 1        | 95.9% (93.4-98.2) | 98.6%      | 204.7             | 19.0              | 93.6%     | 0.43                       | 1.94        |
| `pnnasp20` seed 3             | 0.97 / 1        | 94.6% (91.6-97.2) | 97.8%      | 202.0             | 19.3              | 94.0%     | 0.40                       | 2.00        |

On dev, real clips tie tuned stock: `pos` scores 97.8% and 98.9% against
stock's 98.1%, with overlapping intervals, and catches 18-19 of 21 near
misses against 17. Seeds of a real-clip recipe agree within about a point;
synthetic-only recipes still vary by 8-14 points.

Locked holdout, second look (the final one), at the dev-chosen setting
with the cutoff recalibrated for the all-folds model where needed. An
asterisk marks a deployed file over the 2 FA/h budget even at the 0.99
clamp.

| Model                                     | Setting (dev → deployed) | Holdout recall (95% CI) | Clear only | Near misses of 15 | Rejection | Public FA/h, deployed file | Bedroom / Kitchen / Office |
| ----------------------------------------- | ------------------------ | ----------------------- | ---------- | ----------------- | --------- | -------------------------- | -------------------------- |
| Stock now, replay                         | 0.756 / 5                | 84.8% (79.6-89.4)       | 84.5%      | 4.0               | 56.1%     | 0.89                       | 83.3 / 83.1 / 97.4%        |
| Stock, manifest 0.714 / 5                 | 0.60 / 5                 | 96.5% (94.2-98.8)       | 96.0%      | 11.3              | 20.1%     | 1.56                       | 98.5 / 95.4 / 100%         |
| Stock, Fine-tune +10                      | 0.63 / 5                 | 95.3% (92.7-97.9)       | 94.9%      | 10.7              | 26.0%     | 1.56                       | 97.0 / 94.1 / 100%         |
| Stock, best manifest on the dev grid      | 0.64 / 1                 | 98.2% (96.7-99.7)       | 98.0%      | 13.3              | 14.0%     | 2.00                       | 98.5 / 97.9 / 100%         |
| `synth` seed 1                            | 0.96 / 1                 | 76.9% (70.0-83.3)       | 84.5%      | 9.7               | 92.6%     | 2.00                       | 86.4 / 78.1 / 53.8%        |
| `synth` seed 2                            | 0.97 / 2                 | 85.1% (78.8-91.0)       | 93.9%      | 11.3              | 92.6%     | 2.00                       | 90.9 / 87.3 / 61.5%        |
| `synthnegall` seed 1                      | 0.91 / 1                 | 83.0% (76.6-89.2)       | 91.6%      | 11.3              | 91.2%     | 1.78                       | 87.9 / 86.9 / 51.3%        |
| `synthnegall` seed 2                      | 0.98 / 1                 | 70.8% (63.1-78.4)       | 77.4%      | 9.0               | 94.7%     | 2.00                       | 89.4 / 73.4 / 23.1%        |
| `pos` seed 1                              | 0.99 / 3                 | 91.5% (86.4-96.1)       | 98.0%      | 14.0              | 91.9%     | 2.00                       | 98.5 / 92.4 / 74.4%        |
| `pos` seed 2                              | 0.99 / 1                 | 93.9% (89.5-97.6)       | 99.3%      | 13.7              | 86.5%     | 3.56*                      | 93.9 / 96.6 / 76.9%        |
| `posneg` seed 1                           | 0.99 / 2                 | 93.9% (89.0-98.2)       | 100.0%     | 14.0              | 92.7%     | 3.78*                      | 95.5 / 97.5 / 69.2%        |
| `posnegnegall` seed 1                     | 0.99 / 1                 | 91.8% (86.4-96.6)       | 100.0%     | 13.7              | 98.2%     | 2.22*                      | 95.5 / 95.8 / 61.5%        |
| `pnnasp20` seed 1                         | 0.99 / 1 → 0.80 / 1      | 89.5% (83.9-94.4)       | 97.3%      | 11.7              | 97.2%     | 2.00                       | 90.9 / 93.7 / 61.5%        |
| `pnnasp20` seed 2                         | 0.97 / 1 → 0.99 / 1      | 93.9% (89.0-98.2)       | 100.0%     | 14.0              | 94.9%     | 8.22*                      | 95.5 / 97.5 / 69.2%        |
| `pnnasp20` seed 3                         | 0.97 / 1 → 0.99 / 1      | 91.5% (86.3-96.1)       | 99.7%      | 13.3              | 96.6%     | 2.00                       | 95.5 / 95.4 / 61.5%        |
| Two slots: stock now OR `pos` seed 1      | 0.99 / 5                 | 98.8% (97.2-100)        | 99.3%      | 14.3              | 54.4%     | 2.00                       |                            |
| Two slots: stock now OR `pnnasp20` seed 2 | 0.98 / 2 → 0.99 / 2      | 99.7% (99.0-100)        | 100.0%     | 15.0              | 54.4%     | 8.67*                      |                            |

The full tables (every model on dev and holdout, two-slot rows for every
model, per-stream false accepts, trade-off curves at 1, 2, 4 and 8 FA/h,
matched-recall tables, and the first holdout look beside the second) are
in `REPORT-trackC.md` in the experiment repository.

### Verdict and why it fell short

**Do not deploy a retrained model; the round 1 manifest change stays the
recommendation.**

- **On the holdout, trained models lose**: 89.5-93.9% against 96.5%
  (manifest 0.714 / 5) and 98.2% (0.64 / 1). The whole gap is the 15
  holdout yes clips the judges were uncertain about: trained models catch
  38-58% of them, tuned stock all. Without them, trained models score
  97.3-100% against stock's 96.0-98.0%. Six of the 15 are Office's (6 of its
  13 holdout yes clips), so Office drops to 61-77% for every real-clip
  model. Whether those clips are real "Alexa"s is what the judges disagreed
  on, so the loss may or may not be real; matching stock only on the clear
  cases is no reason to switch.
- **The file you would deploy is not the one measured on dev.** For 4 of
  the 7 real-clip models no cutoff up to the 0.99 clamp meets 2 FA/h at
  the dev-chosen window; they run 2.2-8.2 FA/h.
- **Read speech.** Every retrained model's public false accepts are mostly
  read speech, 2.5-6.0 an hour at the chosen settings against stock's
  0.67, triggered by "lek" and "lex" sounds inside ordinary words. On
  TV-like audio, music and noise they are at or below stock. Holding the
  total at 2 FA/h forces cutoffs of 0.97-0.99. Even relaxing the budget to
  8 FA/h or ignoring read speech lifted holdout recall only to 92-95%.
- **Checkpoint selection.** The trainer keeps the checkpoint with the best
  score on its own validation set, which never tests read speech. With a
  constant learning rate, that score swung between 0.12 and 0.93 during
  training, and the kept checkpoint varied from step 5,000 to 20,000
  between runs.
- **Sound-alikes and real no clips trade recall for rejection**: they lift
  household rejection from 81-87% to 94-97% at a cost of 2-6 points of dev
  recall, mostly on Office.
- **Two slots score best** (97.4-99.7% on the holdout) but cannot be used
  with Wakewright, and replay understates slot 1 by about 6 fired clips.

The retrained files load in LiteRT (Google's current name for the TensorFlow
Lite runtime) with the stock model's tensor types,
but they contain two `SPLIT_V` operations the stock model does not (58
operations against 46 by that review's count) and run in three delegate
partitions instead of one. Whether the tablet's runtime handles them
identically was not checked; none was loaded on a tablet.

### What Track C's review changed

All seven findings were accepted (commit `1f7d5b7`).

| #   | Severity   | Finding                                                                                                                                                     | What changed                                                                                          |
| --- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| 1   | Blocker    | Fold-model recall paired with the all-folds model's FA/h (above).                                                                                           | Fixed; every table regenerated; second holdout look.                                                  |
| 2   | Blocker    | The owner's "uncertain excluded" rows and per-tablet rows were computed but dropped from the report; they show the loss sits in uncertain clips and Office. | Added to every table.                                                                                 |
| 3   | Should fix | Two slots break Wakewright by construction (not "untested"); replay understates slot 1.                                                                     | Stated, with the Kiosk Satellite and Wakewright code that causes it.                                  |
| 4   | Should fix | The report's prose contradicted its own tables (counts, ranges, per-stream claims); the tables reproduced exactly.                                          | Verdict rewritten; per-stream tables added.                                                           |
| 5   | Should fix | Stock baseline differed from phase 1 (replay-only, a finer grid, a different false-wake cap).                                                               | Both stock bars shown everywhere: 0.64 / 1 like for like, 0.714 / 5 as the deployment recommendation. |
| 6   | Should fix | Side effects of cutoffs above 1.0 undocumented; the sweep stopped at 0.98, excluding the reachable 0.99; flat learning rate.                                | Sweep extended to 0.99; clamp documented; decaying learning rate added to next steps.                 |
| 7   | Optional   | A docstring claimed the seed fixes batch order; four crops; the extra `SPLIT_V` operations.                                                                 | Docstring fixed; the rest documented.                                                                 |

## Wakewright clips only

After round 1 ended, the owner asked for coverage and false positives on
the Wakewright clips alone, ignoring public audio. The orchestrator swept
Track C's models over the same harness (a scratch computation that was not
kept; the numbers below are its full output). Rule: on dev, pick the
setting with the fewest false wakes per tablet-day among those with recall
of at least 95%; apply it unchanged to the holdout. Counts are averages
over replay alignments.

Dev, out of fold (241 yes, 288 no), selected rows:

| Model                        | Setting  | Recall | Near misses of 21 | Fired kept of 211 | No clips woken of 288 | False wakes per tablet-day |
| ---------------------------- | -------- | ------ | ----------------- | ----------------- | --------------------- | -------------------------- |
| Stock now                    | 0.76 / 5 | 83.7%  | 5.7               | 187.7             | 137.3                 | 3.57                       |
| Stock, Fine-tune +10         | 0.63 / 5 | 95.0%  | 15.3              | 204.7             | 213.7                 | 5.52                       |
| Stock, at ≥ 95%              | 0.70 / 3 | 95.4%  | 13.0              | 208.0             | 205.3                 | 5.28                       |
| Stock, at ≥ 98%              | 0.64 / 1 | 98.1%  | 17.0              | 210.3             | 246.7                 | 6.36                       |
| `pos` seed 1, at ≥ 95%       | 0.99 / 5 | 97.1%  | 17.7              | 208.3             | 33.3                  | 0.74                       |
| `pos` seed 2, at ≥ 95%       | 0.99 / 5 | 96.0%  | 17.7              | 205.3             | 37.7                  | 0.86                       |
| `posneg` seed 1, at ≥ 95%    | 0.99 / 2 | 95.2%  | 18.0              | 203.7             | 17.0                  | 0.35                       |
| `posnegnegall` seed 1, ≥ 95% | 0.97 / 1 | 95.4%  | 19.0              | 203.0             | 15.3                  | 0.36                       |
| `pnnasp20` seed 1, at ≥ 95%  | 0.99 / 1 | 95.4%  | 18.0              | 205.7             | 17.0                  | 0.39                       |
| `pnnasp20` seed 2, at ≥ 95%  | 0.98 / 2 | 95.2%  | 18.7              | 204.0             | 15.0                  | 0.35                       |
| `pnnasp20` seed 3, at ≥ 95%  | 0.96 / 2 | 95.3%  | 19.3              | 203.7             | 19.0                  | 0.44                       |

Holdout (114 yes, 247 no), all-folds models. "Hindsight" rows choose the
cutoff on the holdout itself and are optimistic.

| Model                 | Setting  | How chosen       | Recall | Near misses of 15 | Fired kept of 99 | No clips woken of 247 | False wakes per tablet-day |
| --------------------- | -------- | ---------------- | ------ | ----------------- | ---------------- | --------------------- | -------------------------- |
| Stock now             | 0.76 / 5 | current          | 83.9%  | 3.7               | 92.0             | 106.7                 | 5.36                       |
| Stock, Fine-tune +10  | 0.63 / 5 | fixed            | 95.0%  | 10.7              | 97.7             | 182.7                 | 9.18                       |
| Stock                 | 0.59 / 5 | hindsight, ≥ 97% | 97.1%  | 12.0              | 98.7             | 199.3                 | 10.01                      |
| Stock                 | 0.64 / 1 | hindsight, ≥ 98% | 98.2%  | 13.3              | 98.7             | 212.3                 | 10.67                      |
| `pos` seed 1          | 0.99 / 5 | dev-chosen       | 90.1%  | 13.3              | 89.3             | 15.3                  | 0.77                       |
| `pos` seed 2          | 0.99 / 5 | dev-chosen       | 92.4%  | 13.0              | 92.3             | 25.3                  | 1.27                       |
| `posneg` seed 1       | 0.99 / 2 | dev-chosen       | 93.9%  | 14.0              | 93.0             | 18.0                  | 0.90                       |
| `posnegnegall` seed 1 | 0.97 / 1 | dev-chosen       | 92.1%  | 14.0              | 91.0             | 7.3                   | 0.37                       |
| `pnnasp20` seed 1     | 0.99 / 1 | dev-chosen       | 76.6%  | 9.7               | 77.7             | 1.0                   | 0.05                       |
| `pnnasp20` seed 2     | 0.98 / 2 | dev-chosen       | 93.9%  | 14.0              | 93.0             | 16.0                  | 0.80                       |
| `pnnasp20` seed 3     | 0.96 / 2 | dev-chosen       | 92.4%  | 13.7              | 91.7             | 14.0                  | 0.70                       |

As summarised to the owner: on Wakewright clips alone the retrained models
wake on roughly a tenth as many no clips as stock at Fine-tune +10, but in
the held-out week they catch 1-5 points fewer yes clips; they recover more
near misses (13-14 of 15 against about 11) but drop 6-10 of the 99 clips
the tablets already woke on. One model, `pnnasp20` seed 1, fell to 76.6%
(77.7 of 99 fired clips kept, 9.7 of 15 near misses). The no clips are stock's own confusers, so
this comparison favours retrained models by construction; on public audio
the same models triggered 2-8 times an hour at these strict cutoffs.

The stock figures here differ slightly from the Track C tables (for
example 83.7% against 84.2% dev for stock now, 95.0% against 95.3% holdout
for Fine-tune +10). This sweep was a separate computation; the sources do
not explain the difference.

## Round 1 conclusion

The answer given to the owner at the end of round 1 (2026-12-05): the
zero-training change, Fine-tune +10 or the stock model with the 0.714 /
window 5 manifest, is the recommendation; neither trained track beats it.
Nothing was deployed. The GPU PC's training distribution (about 75 GB,
holding the only copies of the training checkpoints) was kept at the
owner's choice.
