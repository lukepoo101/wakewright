# Round 1: baselines and the replay harness

Round 1 ran on 2026-12-04 and 2026-12-05. Its first phase built a dataset,
an offline replica of the tablet's wake word pipeline (the **harness**),
and measured what could be gained with no training at all. Its two
training tracks, which had to beat these baselines, are in
[round 1 training](round-1-training.md).

The work was planned and run by AI agents under an orchestrating agent,
with the owner deciding. Every phase was reviewed independently by an
agent from a different model family from the one that wrote it. The
numbers here are the corrected ones from after the phase 1 review; the
first, flawed recommendation is described under
[what the review changed](#what-the-review-changed).

## Starting point

What the tablets actually did on recorded yes clips, from their own
recorded scores:

| Split   | Tablets woke on | Recall      | Of the near-miss yes clips |
| ------- | --------------- | ----------- | -------------------------- |
| Dev     | 220 of 241      | 91% (87-95) | 0 of 21 woke               |
| Holdout | 99 of 114       | 87% (82-92) | 0 of 15 woke               |

So about 1 in 11 (dev) or 1 in 8 (holdout) recorded "Alexa"s went unanswered.
Ranges in brackets here and below are 95% confidence intervals from a
bootstrap over the 60-second groups described next.

## Dataset and splits

- **Groups.** All clips from all tablets, sorted by time, start a new
  group after a gap of more than 60 seconds: 751 groups. A collection
  session stays one group. Groups never straddle splits or folds, so
  retries of the same attempt cannot leak between training and testing.
- **Holdout.** Groups starting on or after 2026-11-28: the last 7 of the
  27 days, 40% of the clips. Locked for final checks.
- **Dev.** The first 20 days, in four chronological folds of whole groups.
  The folds are unbalanced by tablet, so fold results mix time with tablet:

| Fold | Bedroom clips | Kitchen clips | Office clips |
| ---- | ------------- | ------------- | ------------ |
| 0    | 3             | 55            | 87           |
| 1    | 40            | 90            | 3            |
| 2    | 37            | 70            | 32           |
| 3    | 48            | 47            | 50           |

- **Tablet-days** (each tablet counted from its first clip): dev 37.6,
  holdout 19.9. Used to project wakes and false wakes per tablet-day.
- **Rules for later work:** tune only on dev folds; when training, hold
  out a whole fold per run; never train on holdout clips or on any public
  negative audio used for false-accept measurement.

The holdout was opened twice in phase 1: once for the first, flawed
report, and again for the setting re-chosen on dev after the review.
Holdout numbers below are therefore a second look, not a pristine test.

## The replay harness

The harness replays each clip through the same model and the same logic
as the tablet (Kiosk Satellite at commit `cb91cc4`):

- **microWakeWord:** the TFLite Micro front end (via `pymicro-features`,
  which Kiosk Satellite's own port matches), int8 input with
  round-half-to-even, output read as raw/255, the sliding-window mean, the
  firing rule, the 33-inference warm-up and the 2-second cooldown.
  Playback clips use the playback cutoff.
- **openWakeWord:** the mel and embedding models with the tablet's
  deterministic noise pre-warm, the firing rule and the cutoff formula.
- **vsWakeWord:** the bundled model with its full phoneme matcher.

A reviewer checked the front end, quantisation, gates and cutoff maths
line by line against Kiosk Satellite's source and confirmed they match.

Detection on a clip is the share of replay alignments ("phases") on which
the model fires anywhere in the clip. For the stock microWakeWord model
there are three phases (samples 640, 800 and 960, one per 10 ms frame
within an inference); openWakeWord and vsWakeWord replay from 640 only.
Every replay starts from a fresh interpreter.

### Replay parity

**vsWakeWord replays exactly**: on all 24 vsWakeWord clips, the replay
reproduces the tablet's score, threshold, decoded phonemes and edit
distance at sample offset 640. (The bundled model changed on 2026-11-09;
three earlier clips match only the older files.)

**microWakeWord matches in distribution, not clip by clip.** Compared with
each clip's recorded score over 905 clips:

| Test                                                                          | Wakes                                   | Near misses                            |
| ----------------------------------------------------------------------------- | --------------------------------------- | -------------------------------------- |
| Exact (within 1/1275) at one of 30 offsets                                    | 46% of 558                              | 42% of 347                             |
| Tablet score inside the replay's 30-offset range                              | 94%                                     | 93%                                    |
| Exact at one of all 480 sample offsets (120 clips)                            | 96%                                     | 98%                                    |
| Same test with scores shuffled between clips (chance)                         | 61% overall                             |                                        |
| Rank of the tablet score within the 480-offset spread (uniform if faithful)   | mean 0.45, Kolmogorov-Smirnov p = 0.066 | mean 0.51, Kolmogorov-Smirnov p = 0.42 |
| Replay alone wakes at the clip's own threshold, yes clips the tablet fired on | 84% (dev)                               |                                        |

Exact per-clip parity is impossible: the tablet's front end and the
model's streaming buffers carry state from hours of audio before the
clip. Cutting just 240 ms of history from a clip changes its final
probabilities by a median of 0.04. 97% of replay triggers on wake clips
land in the clip's last six inferences, where the tablet's trigger is.

The remaining shortfall (replay wakes on 84% of clips the tablet woke on,
at the tablet's own setting) comes from the cold start and from the
deciding inference sitting at the very end of the clip. To keep it out of
comparisons the harness uses **tablet-score outcomes** for the stock model
at window 5: a recorded wake at threshold T fires at any cutoff up to T; a
near miss that peaked at s fires at any cutoff up to s - 0.03 and never at
s or above; everything else is replayed. With this rule "current settings"
reproduce the tablets' 91%. A trained model has no recorded scores, so it
can only be compared with stock **replayed the same way** (84% dev at the
current setting), never with the tablets' 91%.

### Public negative audio

False accepts per hour were measured on 4.5 hours of public audio,
replayed continuously from a cold start with the 2-second cooldown (one
event = 0.22 FA/h). Each file was resampled to 16 kHz and scaled to
-29.7 dBFS, the median level of the dev no clips.

| Stream  | Hours | Source                                                                                               |
| ------- | ----- | ---------------------------------------------------------------------------------------------------- |
| Speech  | 1.5   | LibriSpeech dev-clean, half the speakers                                                             |
| TV-like | 1.0   | the other half of those speakers, with FMA music 5 dB below and ESC-50 noise 15 dB below (synthetic) |
| Music   | 1.0   | FMA xsmall                                                                                           |
| Noise   | 1.0   | ESC-50                                                                                               |

Every file used is listed, and nothing on the list may be used for
training. Limits: 4.5 hours is coarse and below the 10-24 hours the plan
reviewer asked for; the TV-like stream is synthetic (a real TV corpus
needed a login); no household negative recording was made; and public
audio does not contain household confusers.

## Baselines

All on the corrected harness: playback-aware cutoffs, tablet-score
outcomes for the stock model at window 5, fresh-state replay otherwise.
"Uncertain excluded" rows leave out clips whose label came from the lean.

### Summary: dev, then holdout

| Setting (effective cutoff, normal / playback)                  | Split   | Recall           | Near-miss yes recovered | Rejection   | Wakes per tablet-day | False wakes per tablet-day | FA/h |
| -------------------------------------------------------------- | ------- | ---------------- | ----------------------- | ----------- | -------------------- | -------------------------- | ---- |
| Actual tablet behaviour (as recorded)                          | dev     | 91% (87-95)      | 0 of 21                 | 53% (47-59) | 5.61                 | 3.40                       |      |
|                                                                | holdout | 87% (82-92)      | 0 of 15                 | 60% (54-66) | 4.97                 | 4.97                       |      |
| Current, replayed (Very +3: 0.756 / 0.711)                     | dev     | 91% (88-95)      | 1.0 of 21               | 50% (44-56) | 5.64                 | 3.74                       | 0.89 |
|                                                                | holdout | 88% (84-93)      | 1.7 of 15               | 56% (51-62) | 5.06                 | 5.41                       |      |
| Stock, Very 0 (0.810 / 0.765)                                  | dev     | 73% (68-78)      | 0 of 21                 | 66% (61-72) | 4.48                 | 2.53                       | 0.44 |
|                                                                | holdout | 76% (69-82)      | 0 of 15                 | 70% (64-75) | 4.34                 | 3.73                       |      |
| Stock, Very +10 (0.630 / 0.585)                                | dev     | 98% (95-99)      | 15.3 of 21              | 18% (14-22) | 6.02                 | 6.07                       | 1.56 |
|                                                                | holdout | 97% (94-100)     | 12.0 of 15              | 22% (17-27) | 5.58                 | 9.63                       |      |
| **Manifest 0.714, window 5 (0.600 / 0.564)**                   | dev     | **98% (97-100)** | **17.3 of 21**          | 10% (7-14)  | 6.07                 | 6.68                       | 1.56 |
|                                                                | holdout | **97% (94-100)** | **12.0 of 15**          | 13% (9-17)  | 5.58                 | 10.78                      |      |
| Manifest 0.774, window 2 (0.650 / 0.611; first recommendation) | dev     | 98% (96-99)      | 16.3 of 21              | 17% (14-20) | 6.02                 | 6.16                       | 1.78 |
|                                                                | holdout | 97% (95-99)      | 12.3 of 15              | 17% (13-20) | 5.58                 | 10.35                      |      |
| Manifest 0.714, window 3                                       | dev     | 98% (96-99)      | 16.3 of 21              | 14% (12-17) | 6.03                 | 6.36                       | 1.78 |
|                                                                | holdout | 98% (96-99)      | 12.7 of 15              | 13% (10-16) | 5.61                 | 10.75                      |      |
| Manifest 0.833, window 2                                       | dev     | 97% (95-98)      | 14.3 of 21              | 23% (20-27) | 5.96                 | 5.72                       | 1.56 |
|                                                                | holdout | 95% (92-98)      | 9.7 of 15               | 24% (20-29) | 5.43                 | 9.38                       |      |
| Stock openWakeWord 0.30 (Very +10)                             | dev     | 89% (84-93)      | 17.0 of 21              | 93% (90-96) | 5.56                 | 0.53                       | 1.11 |
|                                                                | holdout | 89% (83-94)      | 12.0 of 15              | 94% (91-96) | 5.07                 | 0.80                       |      |
| Stock openWakeWord 0.40 (Very 0)                               | dev     | 87% (81-91)      | 16.0 of 21              | 94% (92-97) | 5.45                 | 0.43                       | 1.11 |
|                                                                | holdout | 88% (82-93)      | 11.0 of 15              | 95% (92-97) | 5.02                 | 0.65                       |      |

With uncertain clips excluded the picture is the same: actual 92% / 88%,
Very +10 98% / 97%, manifest 0.714 / 5 99% / 97% (dev / holdout).

What the table shows:

- "Current, replayed" reproduces the tablets: 91% against 91% on dev, 88%
  against 87% on the holdout.
- The whole gain is near misses recovered: the recommended setting keeps
  every recorded wake and recovers 17 of 21 dev near misses.
- False wakes per tablet-day roughly double, and those projections are
  lower bounds at these cutoffs. The holdout week was noisier for every
  setting.
- openWakeWord rejects 93-94% of the clips microWakeWord woke on wrongly,
  but selection bias means this cannot show it is better; an on-tablet
  trial would be needed.

### What each Fine-tune step buys (stock model, Very sensitive, dev)

| Fine-tune        | Cutoff (playback) | Recall | Near misses recovered | Fired yes kept | Rejection | False wakes per tablet-day | FA/h |
| ---------------- | ----------------- | ------ | --------------------- | -------------- | --------- | -------------------------- | ---- |
| actual           | -                 | 91%    | 0 of 21               | 100%           | 53%       | 3.40                       |      |
| +0               | 0.810 (0.765)     | 73%    | 0                     | 80.3%          | 66%       | 2.53                       | 0.44 |
| +1               | 0.792 (0.747)     | 77%    | 0                     | 84.1%          | 64%       | 2.74                       | 0.89 |
| +2               | 0.774 (0.729)     | 80%    | 0                     | 87.4%          | 60%       | 2.95                       | 0.89 |
| **+3 (current)** | 0.756 (0.711)     | 91%    | 1.0                   | 99.7%          | 50%       | 3.74                       | 0.89 |
| +4               | 0.738 (0.693)     | 92%    | 2.3                   | 99.8%          | 48%       | 3.93                       | 0.89 |
| +5               | 0.720 (0.675)     | 94%    | 6.3                   | 99.8%          | 42%       | 4.33                       | 0.89 |
| +6               | 0.702 (0.657)     | 94%    | 7.3                   | 100%           | 37%       | 4.69                       | 1.11 |
| +7               | 0.684 (0.639)     | 95%    | 9.7                   | 100%           | 32%       | 5.05                       | 1.11 |
| +8               | 0.666 (0.621)     | 96%    | 11.7                  | 100%           | 29%       | 5.29                       | 1.11 |
| +9               | 0.648 (0.603)     | 97%    | 13.0                  | 100%           | 24%       | 5.68                       | 1.33 |
| +10              | 0.630 (0.585)     | 98%    | 15.3                  | 100%           | 18%       | 6.07                       | 1.56 |

Steps +0 to +2 are stricter than most recorded thresholds, so their fired
clips fall back to replay and those rows understate recall. From +4 up,
each step recovers about one or two near misses and adds 0.2-0.4 false
wakes per tablet-day.

### Manifest-only sweep (stock model, dev)

Each cell is recall / near misses recovered (of 21) / rejection / false
wakes per tablet-day / FA/h. Rows are effective cutoffs at Very +3, with
the manifest `probability_cutoff` (cutoff / 0.84) in brackets. The
window-5 column uses tablet-score outcomes; other windows are replay only.

| Effective (manifest) | w=1                          | w=2                          | w=3                          | w=4                          | w=5                              | w=6                          | w=8                          |
| -------------------- | ---------------------------- | ---------------------------- | ---------------------------- | ---------------------------- | -------------------------------- | ---------------------------- | ---------------------------- |
| 0.50 (0.595)         | 99% / 19.7 / 6% / 7.0 / 3.6  | 99% / 19.7 / 6% / 7.0 / 3.1  | 99% / 19.3 / 7% / 6.9 / 2.9  | 99% / 18.7 / 8% / 6.8 / 2.4  | 100% / 21.0 / 0% / 7.4 / 2.4     | 97% / 18.0 / 14% / 6.4 / 2.2 | 86% / 16.3 / 26% / 5.5 / 1.8 |
| 0.55 (0.655)         | 99% / 19.0 / 8% / 6.8 / 2.7  | 99% / 18.7 / 9% / 6.7 / 2.4  | 99% / 18.0 / 10% / 6.6 / 2.2 | 98% / 17.0 / 12% / 6.5 / 2.2 | 100% / 21.0 / 2% / 7.3 / 1.8     | 95% / 16.7 / 19% / 6.0 / 1.8 | 77% / 16.0 / 39% / 4.6 / 1.6 |
| 0.60 (0.714)         | 99% / 18.0 / 11% / 6.6 / 2.7 | 98% / 17.0 / 12% / 6.5 / 2.2 | 98% / 16.3 / 14% / 6.4 / 1.8 | 97% / 16.3 / 17% / 6.1 / 1.8 | **98% / 17.3 / 10% / 6.7 / 1.6** | 92% / 15.0 / 27% / 5.5 / 1.6 | 63% / 12.3 / 53% / 3.5 / 1.3 |
| 0.65 (0.774)         | 98% / 16.3 / 15% / 6.3 / 2.0 | 98% / 16.3 / 17% / 6.2 / 1.8 | 97% / 15.7 / 20% / 6.0 / 1.8 | 96% / 15.3 / 23% / 5.7 / 1.6 | 96% / 11.7 / 25% / 5.6 / 1.3     | 86% / 12.0 / 37% / 4.7 / 1.3 | 48% / 8.3 / 66% / 2.6 / 1.1  |
| 0.70 (0.833)         | 97% / 14.3 / 24% / 5.7 / 1.6 | 97% / 14.3 / 23% / 5.7 / 1.6 | 95% / 13.0 / 29% / 5.3 / 1.6 | 93% / 10.7 / 32% / 5.0 / 1.1 | 94% / 7.7 / 37% / 4.7 / 1.1      | 78% / 8.0 / 50% / 3.8 / 1.1  | 35% / 5.0 / 78% / 1.6 / 0.7  |
| 0.75 (0.893)         | 95% / 11.0 / 31% / 5.1 / 1.6 | 94% / 9.0 / 35% / 4.8 / 1.3  | 92% / 7.7 / 39% / 4.6 / 1.1  | 91% / 7.0 / 44% / 4.2 / 0.9  | 92% / 1.0 / 49% / 3.8 / 0.9      | 67% / 5.0 / 62% / 2.8 / 0.9  | 23% / 2.0 / 87% / 1.0 / 0.7  |
| 0.80 (0.952)         | 92% / 5.7 / 44% / 4.1 / 1.3  | 91% / 5.0 / 46% / 4.0 / 1.1  | 89% / 4.7 / 50% / 3.7 / 0.9  | 87% / 4.0 / 54% / 3.4 / 0.7  | 76% / 0.0 / 65% / 2.6 / 0.4      | 53% / 2.0 / 75% / 1.9 / 0.4  | 15% / 1.3 / 93% / 0.5 / 0.4  |

Shorter windows recover about as many near misses as window 5 at the same
cutoff once fired clips are scored exactly. The first report's claim that
a short window was worth "several Fine-tune steps" came from the replay
shortfall on window-5 wakes and was withdrawn.

### Other engines and two slots

**vsWakeWord**, replayed on the microWakeWord clips:

| Setting (scale)    | Recall dev | Recall holdout | Rejection | Public FA/h |
| ------------------ | ---------- | -------------- | --------- | ----------- |
| Moderately 0 (1.0) | 33%        | 34%            | 100%      | 0           |
| Very +3 (0.84)     | 37%        | 42%            | 100%      | 0           |
| Very +10 (0.70)    | 41%        | 45%            | 100%      | 0           |

The low recall is mostly how the clips were cut: vsWakeWord fires only
when the wake word is the last thing it decoded, and these clips end at
microWakeWord's detection, often cutting off the end of "Alexa". These
clips cannot judge it, its own 24 clips are too few, and it has no trainer.

**Two microWakeWord slots** (slot 1 the stock model at the current
setting, slot 2 a renamed copy with another manifest), dev:

| Slot 2 setting | Combined recall | Near misses recovered | False wakes per tablet-day | FA/h |
| -------------- | --------------- | --------------------- | -------------------------- | ---- |
| 0.50 / 5       | 100%            | 21.0                  | 7.39                       | 2.44 |
| 0.60 / 3       | 98%             | 16.3                  | 6.52                       | 1.78 |
| 0.65 / 2       | 98%             | 16.3                  | 6.33                       | 1.78 |
| 0.70 / 2       | 97%             | 14.3                  | 6.00                       | 1.56 |
| 0.80 / 1       | 94%             | 6.3                   | 4.67                       | 1.33 |

The same model in both slots adds at most about 2 points over the more
lenient slot alone and never beats the best single setting. A second slot
also breaks Wakewright's judging ([background](background.md#why-the-id-must-stay-alexa)).

### By clip type and tablet

Dev / holdout:

| Subset                   | Actual          | Current, replayed | Recommended (0.714 / 5) | Fine-tune +10 |
| ------------------------ | --------------- | ----------------- | ----------------------- | ------------- |
| Fired yes                | 100% / 100%     | 100% / 100%       | 100% / 100%             | 100% / 100%   |
| Near-miss yes            | 0% / 0%         | 5% / 11%          | 83% / 80%               | 73% / 80%     |
| Bedroom                  | 41/43 / 18/22   | 95% / 86%         | 98% / 100%              | 98% / 100%    |
| Kitchen                  | 144/162 / 69/79 | 90% / 87%         | 98% / 96%               | 97% / 96%     |
| Office                   | 35/36 / 12/13   | 95% / 97%         | 100% / 100%             | 100% / 100%   |
| Recorded during playback |                 | 89% / 90%         | 98% / 98%               | 97% / 98%     |
| Not during playback      |                 | 94% / 87%         | 99% / 96%               | 99% / 96%     |

Actual recall is similar across tablets; Kitchen has the most misses in
absolute terms because it has the most clips. An earlier "Kitchen is
weakest" finding came from scoring playback clips at the normal cutoff
(67-72% of Kitchen's yes clips were recorded during playback).

## The recommendation

Rule, applied on dev only: maximise recall with public FA/h at most 2.0
and projected false wakes at most twice the tablets' actual rate (6.8 per
tablet-day).

| Rank | Setting                         | Dev recall | Near misses | False wakes per day | FA/h |
| ---- | ------------------------------- | ---------- | ----------- | ------------------- | ---- |
| 1    | Manifest 0.714, window 5        | 98.5%      | 17.3        | 6.68                | 1.56 |
| 2    | Two slots: current OR 0.774 / 2 | 98.1%      |             |                     |      |
| 3    | Manifest 0.714, window 3        | 97.8%      |             |                     |      |
| 4    | Manifest 0.774, window 2        | 97.6%      |             |                     |      |
| 4    | Fine-tune +10                   | 97.6%      |             | 6.07                | 1.56 |

The top three are within one recovered near miss of each other, and
Fine-tune +10 within two. On the holdout, opened for the second time only after this revised choice,
the recommended manifest, Fine-tune +10 and 0.774 / 2 all score 97%. The
alternatives are effectively tied:

| Setting                    | Dev recall | Holdout recall | Dev false wakes per tablet-day |
| -------------------------- | ---------- | -------------- | ------------------------------ |
| Fine-tune +10, stock files | 98%        | 97%            | 6.1                            |
| Manifest 0.774, window 2   | 98%        | 97%            | 6.2                            |
| Manifest 0.714, window 5   | 98%        | 97%            | 6.7                            |

Round 1's recommendation was therefore: either set Fine-tune +10 (no
files), or upload the stock `alexa.tflite` with this manifest and keep the
tablets at Very sensitive, Fine-tune +3 (effective cutoff 0.600, 0.564
during playback):

```json
{
  "type": "micro",
  "wake_word": "Alexa",
  "model": "alexa.tflite",
  "trained_languages": ["en"],
  "version": 2,
  "micro": {
    "probability_cutoff": 0.714,
    "sliding_window_size": 5,
    "feature_step_size": 10,
    "tensor_arena_size": 22348,
    "minimum_esphome_version": "2024.7.0"
  }
}
```

This is the stock v2 manifest with only the cutoff changed (its author and
website fields are left out here). Expected effects: about 1 in 35-50 recorded "Alexa"s missed instead of 1
in 8-11; about twice the false wakes; and more quiet attempts recorded,
because the near-miss line drops to 0.45. **Nothing was deployed in
round 1**; deploying was left to the owner.

## What the review changed

The first phase 1 report recommended manifest 0.774 with window 2 and
reported recall rising from 78% to 96% (dev). An independent review found
nine problems, three of them blockers. All were accepted and fixed; the
recommendation changed.

| #   | Severity   | Finding                                                                                                                                                                                                                      | What changed                                                                                                                                                                                                                                                               |
| --- | ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Blocker    | Resetting the microWakeWord model did not clear TFLite's streaming state, so state leaked between clips and phases and corrupted every cache, parity run and evaluation. The same clip replayed twice gave different scores. | The interpreter is recreated on every reset; a test checks a rebuilt cache is identical. Every number was rebuilt. "32% of triggers more than 1 s early" became 3.4%.                                                                                                      |
| 2   | Blocker    | The evaluation command scored all dev folds together, so a model trained on dev would be scored in-sample.                                                                                                                   | Added `--folds` and an out-of-fold mode, and a bold in-sample warning otherwise.                                                                                                                                                                                           |
| 3   | Blocker    | The playback scale (-0.05) was ignored; 27-37% of clips were recorded during playback. This understated "current" recall and produced the false "Kitchen is weakest" finding.                                                | Every setting carries a playback cutoff.                                                                                                                                                                                                                                   |
| 4   | Should fix | 72% of the dev headline gain (and 49% of the holdout's) came from fired clips the tablet already caught but the cold replay missed. Actual recall is 220/241 and 99/114, not "1 in 5 missed".                                | Headline starts from the actual rate; near misses recovered and fired clips kept are reported separately; tablet-score outcomes for window 5; recommendation re-chosen on dev: 0.714 / 5.                                                                                  |
| 5   | Should fix | Frames per inference, warm-up length (34 instead of 33) and tensor shapes were hard-coded; every `.tflite` was assumed to be microWakeWord.                                                                                  | Derived from the model.                                                                                                                                                                                                                                                    |
| 6   | Should fix | Report errors: replay-at-own-threshold figures, 61 leaned clips (really 46), Bedroom zero-gap counts, openWakeWord's reachable range.                                                                                        | Corrected.                                                                                                                                                                                                                                                                 |
| 7   | Should fix | The negative-audio level used holdout clips; the false-accept replay reset every 10 minutes despite saying it did not.                                                                                                       | Level from dev only (-29.7 dBFS); one continuous replay per stream.                                                                                                                                                                                                        |
| 8   | Should fix | Per-day projections included session clips and used the wrong tablet-day count; deployment notes missed the reload-on-overwrite behaviour and told users to upload into a folder.                                            | Fixed; reload caveat and upload instructions corrected.                                                                                                                                                                                                                    |
| 9   | Optional   | Degenerate confidence intervals on one-group subsets, silent defaults for unknown sensitivity names, an unmodelled energy-gate reset, fold skew, a manifest cutoff above 1.0 in the sweep.                                   | Fixed, except the energy-gate reset, which is documented (no evaluation uses the energy gate). Cutoffs above 1.0 were marked unreachable; Track C later read in Kiosk Satellite's source that it accepts them and clamps the scaled cutoff at 0.99 (ESPHome rejects them). |

The leak was caught because the reviewer replayed the same clip twice in
one process and got different results, then rebuilt a cache from scratch
and compared.

## Audio audit

Medians per tablet and label (dBFS unless stated):

| Tablet  | Label | n   | Clip RMS | Peak  | Noise floor | Speech | SNR  | Energy above 4 kHz | 99% roll-off (Hz) | Reaches full scale | Zero runs of 20 ms or more |
| ------- | ----- | --- | -------- | ----- | ----------- | ------ | ---- | ------------------ | ----------------- | ------------------ | -------------------------- |
| Bedroom | no    | 151 | -40.6    | -20.7 | -57.9       | -33.4  | 22.5 | 2.0%               | 4810              |                    | 2.0%                       |
| Bedroom | yes   | 65  | -28.7    | -6.3  | -58.0       | -21.4  | 35.4 | 0.9%               | 3990              | 7.7%               | 12.3%                      |
| Kitchen | no    | 193 | -29.5    | -12.6 | -38.3       | -25.2  | 12.3 | 1.0%               | 3970              |                    | 0%                         |
| Kitchen | yes   | 245 | -22.6    | -1.4  | -36.5       | -16.5  | 19.8 | 1.1%               | 4040              | 11.4%              | 0%                         |
| Office  | no    | 198 | -29.6    | -11.0 | -38.3       | -23.2  | 14.7 | 0.5%               | 3290              |                    | 0.5%                       |
| Office  | yes   | 62  | -27.1    | -4.8  | -38.0       | -21.0  | 17.4 | 0.6%               | 3540              | 19.4%              | 3.2%                       |

Findings:

1. **Clipping happens, and Wakewright does not flag it.** 8-19% of yes
   clips per tablet reach full scale; 45% of Kitchen yes clips peak above
   -1 dBFS. It does not lower the stock model's recall today (full-scale
   clips are caught about 90% of the time), but a trained model must cope.
   Lowering the gain a few dB on Kitchen and Office is worth testing.
2. **Bedroom has exact-zero gaps** of up to 470 ms in some yes clips, and
   a noise floor 20 dB below the others: it looks like noise suppression
   or the echo canceller gating the signal. The sources disagree on the
   count: the report says 12 clips with 1-16 runs each, the reviewer
   counted 8 clips; the table's 12.3% of 65 is 8 clips, so "12" may be the
   percentage. Not reconciled.
3. **Office is band-limited**: 99% roll-off at 3.3-3.5 kHz against 4-4.8
   kHz elsewhere. Stock openWakeWord does worst there.
4. **Kitchen has the noisiest floor**, -37 to -38 dBFS.
5. No DC offset and no sign of digital gain after quantisation.

## What phase 1 could not verify

- The tablets' installed Kiosk Satellite version, and whether any tablet
  has the energy gate or noise suppression on (the replay assumes the
  defaults: both off).
- microWakeWord per-clip parity (impossible without audio from before each
  clip).
- Real household false-accept rates.
- Every label: the owner checked many clips by ear, not all.

## Repeating it

The harness lives in the experiment repository (`src/wwlab`; see
[where things are](artefacts.md)). In outline: export clips from
Wakewright with read-only requests, build the dataset (`wwlab.dataset`),
copy the stock models from the Kiosk Satellite source, build the negative
streams (`wwlab.negatives`), build per-clip probability caches
(`wwlab.cache`), then run `wwlab.baselines`, `wwlab.parity`,
`wwlab.vsww_eval` and `wwlab.audit`. A candidate model is evaluated with
one command:

```sh
uv run wwlab-eval path/to/alexa.tflite --folds 3     # trained without fold 3: score fold 3 only
uv run wwlab-eval --oof 0=f0/alexa.tflite,1=f1/alexa.tflite,2=f2/alexa.tflite,3=f3/alexa.tflite
uv run wwlab-eval path/to/alexa.onnx                 # an openWakeWord classifier
uv run wwlab-eval models/stock/alexa.tflite --replay-only   # stock scored like a trained model
```

Options set the cutoffs and windows to sweep; `--holdout` also scores the
locked holdout and is meant only for a setting already chosen on dev (it
is refused with `--oof`). Output is a table of recall and rejection with
group-bootstrap intervals, rows by clip type and tablet, projected wakes
and false wakes per tablet-day, and FA/h on the public streams. A new
microWakeWord model takes about 20 seconds; an openWakeWord model about a
minute.
