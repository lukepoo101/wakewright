# Round 2: method

Round 2 ran on 2026-12-06. At the owner's request the same task was given
to a new lead agent from a different model family, told to beat round 1
however it could. It kept round 1's data, labels and harness, and changed
the approach: instead of training a new model, **fine-tune the stock
microWakeWord model's own weights and write them back into a byte-for-byte
copy of its file**. This page covers the method in enough detail to repeat
it; the one-shot final test is in
[final evaluation](round-2-final-evaluation.md).

Each increment was reviewed by an agent from a different model family from
the one that built it before anything was built on it. Commits in the
experiment repository: `4ac9fbb`, `72c67e2` (increment 1), `3931129`
(increment 0), `b7df5d5` (increment 2), `05d4fef` (increments 3 and 4),
`9f99896` (pre-registered plan), `59aa9f1` (increment 5), `b93dc94`
(reviewed report). No round 1 file was changed.

## Starting facts

- **Numbers to beat** (replay, old holdout of 114 yes and 247 no clips):
  stock Fine-tune +10 95.3%; stock with round 1's manifest (0.60 / 5)
  96.5%; stock at 0.64 / window 1, the best on round 1's grid, 98.2% at
  2.00 public FA/h; round 1's retrained models 90-94%.
- **The stock model**: 24,481 parameters, `mixednet` (first convolution
  kernel 5, stride 3, 32 filters; depthwise kernels 5, 9, 13 and 21;
  pointwise 64 × 4 with batch normalisation folded into the bias; a stream
  of 5 frames flattened to 320; one dense output). One XNNPACK delegate
  partition, with only `QUANTIZE` outside it; no `SPLIT_V`. The round 2
  plan, checker and report count 45 operations; one early round 2 note and
  the round 1 Track C review count 46, a difference the sources do not
  resolve (probably counting the delegate or a subgraph).
- 16 of the 21 dev near-miss yes clips happened during kiosk playback, and
  18 of 21 on Kitchen.
- Loud clips nearly saturate the first convolution (387 against a ceiling
  of 393), which matters for clipping augmentation.
- **Float is not good enough.** The plan reviewer measured the stock
  model's dequantised float graph against its int8 graph on 60 dev clips:
  per-inference differences of median 0.036, 90th percentile 0.076, maximum
  0.115. The immediate-trigger margin is 0.03, so a float "replica" would
  flip decisions. Any training had to reproduce the int8 arithmetic
  exactly.

## Plan review

The plan reviewer raised five blockers; all were accepted and built in.

1. **Picking checkpoints on the held-out fold breaks out-of-fold scoring.**
   With about 60 yes clips and 5 near misses per fold, the selection would
   be the result. Adopted: a fixed schedule, the final averaged
   checkpoint, no early stopping, and every piece of real, background,
   mined or augmented audio respecting folds.
2. **A soup across folds has no out-of-fold estimate.** (A soup is a model
   whose weights are the average of several training runs.) Adopted: soup
   seeds within a fold for out-of-fold scoring; the deployed model is the
   same soup trained on all four folds, with its operating point chosen by
   the same label-free rule on a calibration stream, so the shipped file is
   measured (a round 1 failure).
3. **Rebuilding the dataset moves the old splits** (the holdout start is
   derived from the last 25% of days). Adopted: freeze splits by clip id,
   never rebuild on merged data, and export new clips last.
4. **The roles of negative audio were not disjoint.** Adopted: a strict
   four-way partition with a hashed manifest, and round 1's 4.5-hour stream
   locked away from every non-stock model.
5. **No winnable success criterion.** Holdout headroom was 2-4 clips of
   114, and 2.00 FA/h is 9 events in 4.5 hours. Adopted: a pre-registered
   paired comparison (candidate minus stock on the same clips), stock
   recalibrated by the same rule, and public FA/h on at least 50 hours.

Also adopted: patch the stock file in place with fixed-scale
quantisation-aware training (below); a loss that mirrors the tablet's
sliding-window gate; an exact operation-set and version check against
stock; stratifying results by recorded threshold; labelling the old
holdout honestly as a third look; and a **primed replay** alongside the
cold one, to rule out a cold-start shortcut. The suggestion to ask the
owner to relabel the uncertain yes clips was overruled, because the owner
had ruled it out.

## Increment 0: disjoint negative audio and a locked harness

Public audio was split into four roles (the planned mining role 2 was
folded into role 1, and role 4 split into 4A and 4B) with no speaker, file or checksum
overlap, checked against round 1's list:

| Role | Hours | Content                                                                                                                                                                                                                 | Used for                                 |
| ---- | ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| 1    | -     | the public microWakeWord negative feature sets (speech, dinner party, no speech): entries with index mod 10 ≠ 0                                                                                                         | training and hard-negative mining        |
| 3    | 19.97 | speech 7.97 h (LibriSpeech test-clean and dev-other), TV-like 6.00 h (synthetic mixes of LibriSpeech dev-other and MUSAN us-gov speech with music and noise), music 4.00 h (all five MUSAN music folders), noise 2.00 h | choosing settings on dev and calibration |
| 4A   | 4.5   | round 1's exact stream                                                                                                                                                                                                  | locked; comparison with round 1          |
| 4B   | 49.52 | speech 15.30 h (LibriSpeech test-other and MUSAN us-gov), TV-like 15.00 h (same sources mixed with music and noise), music 15.00 h, noise 4.22 h (MUSAN)                                                                | locked; final false-accept test          |

All streams are levelled to round 1's -29.7 dBFS. On Role 4B one event is
0.02 FA/h. A 200-slice pool of 1.5-second non-silent Role 3 segments
provides the primes for primed replay.

The harness (`round2/eval/`) scores dev out of fold with paired 60-second
group-bootstrap 95% intervals (1,000 resamples) and Garwood Poisson
intervals for FA/h. Cold replay uses 3 offsets; primed replay prepends one
of 3 fixed primes at each of 3 offsets (9 runs). A model check
(`verify_model`) compares the operation set, partition count, operation
versions and output quantisation with stock. A `--unlock-final` guard
protects the locked sets and writes every unlock to an append-only ledger.

Stock was calibrated on Role 3 by the same label-free rule later used for
candidates: the largest recall within a Role 3 FA/h budget, over cutoffs
0.30-0.95 and windows 1, 2, 3 and 5.

| Stock setting (effective cutoff / window) | Cold recall (clear only) | Primed recall | Fired kept of 211 | Near misses of 21 | Cold rejection | Role 3 FA/h [95% CI], events | Role 4A FA/h |
| ----------------------------------------- | ------------------------ | ------------- | ----------------- | ----------------- | -------------- | ---------------------------- | ------------ |
| Current 0.756 / 5                         | 84.2% (85.0%)            | 80.0%         | 189.0             | 5.7               | 51.2%          | 1.15 [0.73-1.73], 23         | 0.89         |
| Fine-tune +10, 0.630 / 5                  | 95.2% (95.0%)            | 92.2%         | 204.7             | 15.7              | 25.5%          | 1.90 [1.35-2.61], 38         | 1.56         |
| Round 1 manifest, 0.600 / 5               | 96.0% (96.0%)            | 93.5%         | 206.0             | 16.3              | 19.9%          | 2.10 [1.52-2.84], 42         | 1.56         |
| Round 1 best, 0.64 / 1                    | 98.1% (98.3%)            | 97.1%         | 210.3             | 17.0              | 14.4%          | 2.70 [2.03-3.53], 54         | 2.00         |

Stock's best on Role 3 at each budget: ≤ 0.5 FA/h 0.95 / 1, 73.3% cold;
≤ 1.0 0.82 / 3, 87.6%; ≤ 1.5 0.77 / 1, 93.8%; ≤ 2.0 0.71 / 2, 96.5%. The
stock Fine-tune slider (0 to +10 at Very sensitive) spans 73.6% to 95.2%
recall and 0.95 to 1.90 Role 3 FA/h.

The review found two blockers. Role 3's music was all classical, because
MUSAN was sliced by sorted path and one folder sorts first, while Role 4B
had pop with vocals; and the lock guarded only one function while helpers
ran unguarded. Role 3 was rebuilt stratified by folder (about 11 GB
re-downloaded) and the guard moved into the helpers. The first Role 3
build's stock numbers (for example 0.64 / 1 at 3.00 FA/h) were replaced by
the table above. The reviewer verified that stock reproduces round 1
exactly on all 529 dev clips and three offsets, and that no holdout clip
was in any round 2 cache.

## Increment 1: an exact replica and an in-place patcher

- A parser for the stock `alexa.tflite`, a PyTorch replica that uses the
  stock model's activation scales exactly (**fixed-scale
  quantisation-aware training**), an int8 reference implementation, and a
  feature extractor for the 320-wide input of the final dense layer.
- A **patcher** that overwrites only the quantised weights, per-channel
  weight scales and int32 biases inside stock's 55,856-byte file. Every
  activation scale, zero point, operation version and graph edge stays
  byte-identical. 18 tensors (10 weights, 8 biases; two zero bias buffers
  stay frozen) are trainable, 24,481 parameters in all.
- Verification: 0 differences in 29,200 inferences between the PyTorch
  replica and LiteRT on stock and on a model with every layer perturbed; a
  byte-identical round trip; patched files keep one partition. A forward
  and backward pass over 256 three-second clips takes about 100 ms on the
  GPU PC.

The review found that the patcher accepted zero or non-finite scales
(which corrupted weights and split the delegate into two partitions) and
wrote the file before verifying it, and that one weight-scale mode halved
or zeroed gradients on each channel's largest weight. Both were fixed.

## Increment 2: retraining only the last layer

Six recipes retrained only the final dense layer (321 parameters) on exact
int8 features, each patched into stock. On Role 3 (dev, out of fold) the
best head gained a little: at ≤ 1.0 FA/h 90.0% against stock's 87.6%; at
≤ 2.0 97.4% against 96.5%, with household rejection up (49.1% against 37.2% at ≤ 1.5; 10-15 points
in the trainer's own dinner-party diagnostic). TV
false accepts barely moved. Conclusion: a frozen backbone is not enough;
the convolutions had to be trained.

## Increment 3: end-to-end fine-tuning

- **Trainable:** all 18 tensors, through the fixed-scale replica, on the
  GPU PC. Every fold model and all-folds model is patched into stock and
  checked three ways: 55,856 bytes, 45 operations and one partition; the
  model check passes; and 0 of 255 uint8 differences between LiteRT replay
  and PyTorch on every clip at all three offsets.
- **Data:** dev clips in four time-contiguous folds; a fold-k model never
  sees fold k or anything derived from it. 24 augmented copies of each dev
  clip from the other folds: gain, clipping, an Office-like 3.4 kHz
  low-pass, Bedroom-like zero dropouts, room impulse responses, noise.
  Synthetic "Alexa" clips (weight 1), real positives (weight 2), and
  near-miss and playback yes clips weighted twice.
- **Two stages:** 3,000 steps with a cosine learning rate from 2e-4 to
  1e-5; the averaged model then mines 20,000 new hard windows per source
  from Role 1; then 1,500 steps from 6e-5 to 5e-6. Exponential moving
  average decay 0.995; the final averaged weights are exported.
- **Loss:** a multiple-instance loss through the sliding window (w = 5,
  positive target 0.98); one-sided distillation to the stock model's logits
  (only increases above stock are penalised, so the model may not become
  more trigger-happy than stock on negatives); an L2 pull towards the stock
  weights.
- **Soup:** the weight average of three seeds, within each fold for
  out-of-fold scoring and over all folds for the deployable file.

Recipes: `E1_bal` (real household negatives at weight 0.5; distillation
weight 2.0 on speech negatives and 0.3 on dinner-party and no-speech
negatives; L2 pull 1e-4), `E2_tight` (L2 pull 4e-4; speech distillation
5.0; dinner-party and no-speech negatives weighted twice, distillation
0.5), `E4_pos2` (E1 with real positives at weight 2 and synthetic at 1;
added after the first fold showed E1 and E2 settling at low cutoffs and E2
capping at 96.7% recall), `E3_pos_only` (E4 with real household negatives
at weight 0, as a control). Recipe choice was adaptive (E4 was added after seeing fold 0),
but all three land within about 0.6 points at four-fold out-of-fold.

`E4_pos2` soup on Role 3 (dev, out of fold):

| Role 3 budget | Stock cold / primed (setting) | `E4_pos2` soup cold / primed (setting, manifest at Very +3) | Near misses of 21 | Rejection (stock) | Paired difference vs stock, cold [95% CI] |
| ------------- | ----------------------------- | ----------------------------------------------------------- | ----------------- | ----------------- | ----------------------------------------- |
| ≤ 0.5         | 73.3% / 71.0% (0.95 / 1)      | 98.1% / 97.4% (0.75 / 5, 0.893)                             | 19.7              | 90.5% (80.9%)     | +24.8 [+18.1, +31.4]                      |
| ≤ 1.0         | 87.6% / 84.7% (0.82 / 3)      | 98.9% / 98.7% (0.50 / 3, 0.595)                             | 20.0              | 72.9% (54.2%)     | +11.3 [+7.6, +15.6]                       |
| ≤ 1.5         | 93.8% / 92.0% (0.77 / 1)      | 99.2% / 98.9% (0.55 / 1, 0.655)                             | 20.0              | 72.5% (37.2%)     | +5.4 [+3.0, +8.4]                         |
| ≤ 2.0         | 96.5% / 94.3% (0.71 / 2)      | 99.3% / 99.0% (0.30 / 2, 0.357)                             | 20.0              | 47.2% (26.9%)     | +2.8 [+1.1, +4.6]                         |

Two problems were visible already: the scores were nearly bimodal (95% of
primed yes replays at 0.90 or above, 77% of no replays below 0.10), so the
Fine-tune slider moved recall by only 0.7 points; and `E3_pos_only`
reported 100% recall, 0% rejection and 0.00 FA/h, which made no sense.

## The domain-shortcut scare

`E3_pos_only` looked like a model that had learned "tablet microphone audio
means wake". The orchestrator tested that at once with the 70 household
"Stop" clips: same tablets, rooms and microphones, never trained on.
Replayed cold, stock fired on 5-6 of 70; `E3` on all 70; and the
`E4_pos2` all-folds soup on 8 of 70 at 0.75 / 5 and 17 of 70 at 0.50 / 3,
with a median peak score about 30 times stock's. That looked like a
partial household-domain shortcut, and a reviewer was asked specifically
to break the result.

The evidence came back **against** a domain shortcut:

- Primed, on the 60 "Stop" clips that do not contain the wake word, every
  E-model fired on 0 of 60 at every budget (stock 0-1.7%).
- On the 10 "Stop" clips whose judges found the wake word in them too,
  never trained on, the `E4` soup caught 80% at ≤ 0.5 FA/h against
  stock's 33%.
- Tablet-like distortions of Role 3 audio (loudness, clipping, 3.4 kHz
  low-pass, a kitchen-like noise floor, zero gaps) caused no false-accept
  explosion, except a mild low-pass bump (0.46 to 0.60 FA/h).
- On 600 synthetic "Alexa" clips from no tablet, `E4` scored 98.8-99.7%
  against stock's 96.2-97.0%.
- Early triggers looked genuine: every clip that fired more than 0.5 s
  before its end also fired at its end, and the reviewer judged the early
  detections to be real wake words that stock had missed.
- Recall was consistent across folds and tablets.

### The cause: a cold-start training bug

The training loss penalised negative windows only on their last 12 outputs
(when the model has full context), while the positive score took the
maximum over **all** outputs, including the warm-up at the start of each
window. So a model could earn positive credit from the transient a
streaming model produces right after a reset.

`E3`, with no household negatives to push back, learned "cold-start
transient means wake": on 3 seconds of digital silence from a fresh state
it scored 0.983, and once primed it had 0% recall. Its 0.00 FA/h only
appeared because false-accept counting skips the first 33 inferences.
`E1`, `E2` and `E4` had a milder spike: on 200 cold Role 3 speech
segments, the maximum over the first 33 inferences had a median of 0.549
for the `E4` soup against stock's 0.000, and disappeared after that. This
inflated `E4`'s cold recall (98.1%, against 97.5% from inference 33 on and
97.4% primed); primed results were clean, which is why the steady-state
gain is real. Kiosk Satellite skips the first 33 inferences in live use,
so on a tablet the transient matters mostly after a reset.

The `E4_pos2` soup was nonetheless deployed to the tablets that afternoon
at the owner's request ([deployment](deployment.md#history)).

## Increment 4: the fix (`E5_clean`) and temperature

`E5_clean` is `E4_pos2` with four changes:

1. No positive credit before inference 33, the receptive-field warm-up.
2. Negative loss and distillation applied to all 60 outputs of each Role 1
   window, not just the last 12.
3. 25% of Role 1 windows passed through a per-channel 3.4 kHz low-pass
   table, to match Office.
4. Positive target 0.97 instead of 0.98.

Trained as 3 seeds × (4 folds + all folds) and souped within each fold;
all 30 patched models pass the model check and exact parity. Two ablations
showed the recall cost comes from the fix itself (positive masking plus
all-frame negatives), not from the low-pass or target change.

**Temperature.** To undo the bimodal scores, the final dense layer's
weights and bias are divided by τ before re-quantising (`soup_tau1.5`,
`soup_tau2`). The ranking of clips is unchanged (ROC within ±0.1 point),
but the operating points move to deployable manifest values, the slider
works again and the near-miss band returns.

| Model (manifest 0.9 / 5, Very sensitive, Fine-tune 0 to +10) | Recall span                | Role 3 FA/h span |
| ------------------------------------------------------------ | -------------------------- | ---------------- |
| Stock                                                        | +21.6 points               | 0.95 to 1.90     |
| `E5` soup, τ = 1                                             | +1.1                       | 0.70 to 1.54     |
| `E5` soup, τ = 1.5                                           | +1.9                       | 0.24 to 1.30     |
| `E5` soup, τ = 2                                             | **+7.9** (89.8% to 97.65%) | **0.09 to 1.05** |

At τ = 2, 41-54% of unfired yes clips fall in the near-miss band (from 75%
of the cutoff up to the cutoff), so Wakewright keeps collecting near
misses.

### `E5_clean` soup, τ = 2, on Role 3 (dev, out of fold)

| Role 3 budget | Cold / primed recall (setting, manifest at Very +3) | Clear only | Near misses of 21 | Rejection (stock) | Role 3 FA/h: speech / TV / music / noise / all | Paired difference vs stock, cold; primed |
| ------------- | --------------------------------------------------- | ---------- | ----------------- | ----------------- | ---------------------------------------------- | ---------------------------------------- |
| ≤ 0.5         | 97.1% / 96.5% (0.72 / 5, 0.857)                     | 99.2%      | 20.0              | 91.0% (80.9%)     | 0.44 / 0.67 / 0.25 / 0.00 / 0.43               | +23.8 [+16.9, +30.7]; +25.6              |
| ≤ 1.0         | 97.6% / 97.2% (0.65 / 5, 0.774)                     | 99.5%      | 20.0              | 86.1% (54.2%)     | 1.22 / 1.13 / 0.38 / 0.00 / 0.90               | +10.1 [+5.6, +14.8]; +12.5               |
| ≤ 1.5         | 98.3% / 98.2% (0.58 / 5, 0.691)                     | 99.5%      | 20.0              | 81.2% (37.2%)     | 2.10 / 1.79 / 0.50 / 0.00 / 1.48               | +4.6 [+1.2, +8.1]; +6.2                  |
| ≤ 2.0         | 98.6% / 98.3% (0.54 / 5, 0.643)                     | 99.7%      | 20.0              | 77.3% (26.9%)     | 2.57 / 2.33 / 0.50 / 0.00 / 1.83               | +2.1 [-0.1, +4.2]; +4.0                  |

The all-folds file's Role 3 FA/h at the same settings (0.40, 0.90, 1.35,
1.90) matches the fold mean (0.43, 0.90, 1.48, 1.83), so the shipped file
behaves like the measured ones. (An orchestration-ledger entry quotes 0.50 / 0.75 / 1.35
/ 2.05 for it; those are the untempered soup's figures.)

### The cold-start battery

| Test                                                    | Stock         | `E4` soup                     | `E5` soup, τ = 1 | `E5` soup, τ = 2                   |
| ------------------------------------------------------- | ------------- | ----------------------------- | ---------------- | ---------------------------------- |
| 3 s of digital zeros, max over the first 33 inferences  | 0.016         | 0.067                         | 0.004            | 0.055-0.067                        |
| 200 cold Role 3 speech segments, first 33: median / p95 | 0.000 / 0.078 | 0.549 / 0.875                 | 0.000 / 0.027    | 0.004 / 0.129                      |
| Pure household "Stop" clips woken (dev only, 42 clips)  | 0-2.4%        | 0.6-43.8% cold, 0-0.4% primed | 0.0%             | 0.0% cold and primed, every budget |

The τ = 2 lift on zeros is a flat calibration effect on low logits, far
below the operating cutoffs (0.54-0.72), not a transient.

### Known costs, not fixed

- **Office low-pass.** On the full Role 3 stream passed through a 3.4 kHz
  low-pass, the shipped all-folds τ = 2 file's FA/h rises from 0.40 to 0.80
  at 0.72 / 5, 0.90 to 1.20 at 0.65 / 5 and 1.35 to 1.75 at the deployed
  0.58 / 5, mostly on speech and TV-like audio, while stock's falls (0.45 to
  0.30). (The untempered out-of-fold soup goes from 0.40 to 0.70 at ≤ 0.5.) The table matches the level drop but not the full shape of
  Office audio. A next step, not run: pass positives through the same table
  at the same rate.
- **Office recall on dev.** At ≤ 1.0, Office is 89.8% for `E5` against
  stock's 96.3% and `E4`'s 98.1% (36 clips, so about 2-3 clips). `E5` needs
  higher cutoffs to meet budgets, and several Office clips peak at 0.8-0.9.
  Kitchen (98.8% against 84.6%) and Bedroom (100% against 91.5%) keep their
  gains.
- Overall, `E5` gives up about a point of dev recall against `E4` in
  exchange for no cold-start artefact, no wakes on pure "Stop" clips and a
  working slider.

## Pre-registration

Before any new clip was exported or any locked set opened, the plan for
the final test was committed (`round2/FINAL_PLAN.md`, commit `9f99896`,
19:32 UTC): the candidate file by checksum, three operating points chosen
on dev and Role 3 only, the stock bars, the sets, the split rule for new
clips and the win criterion. The test itself is in
[final evaluation](round-2-final-evaluation.md).

## Repeating it

The training and patching code (from `stock_qat/`, `head_exp/`, `e2e_ft/`,
and the model check) is published in [`code/round-2/`](code/README.md);
the harness, `final_eval/`, the deployment package, and the evaluation and
reporting scripts in those three folders that wrap the harness are not
([what is not published](code/README.md#what-is-not-published-and-why)). The full code
is in `round2/` of the experiment repository
([where things are](artefacts.md)): `round2/eval/` (harness, model check,
lock), `round2/stock_qat/` (parser, fixed-scale replica, patcher),
`round2/head_exp/` (increment 2), `round2/e2e_ft/` (training, souping,
patching and the cold-start battery; `train_e2e.py` holds the loss),
`round2/final_eval/` (fresh export and the one-shot run) and
`round2/deploy/` (the package). In outline:

1. Freeze the round 1 splits by clip id. Build the four negative roles and
   their hashed manifest.
2. Parse the stock model and confirm the replica matches LiteRT exactly
   (0 differences) before training anything.
3. On a CUDA machine, train each recipe as 3 seeds × (4 folds + all folds)
   with the fixed schedule; soup within each fold.
4. Patch each soup into the stock file; run the model check and the parity
   check on every clip.
5. Score dev out of fold on Role 3, cold and primed; pick operating points
   by the label-free rule; apply the temperature and check the slider and
   near-miss band.
6. Run the cold-start battery and the "Stop" clip check.
7. Pre-register, then export new clips and run the locked evaluation once.

GPU nondeterminism means a rerun will not reproduce the same file bit for
bit.
