# Lessons

Evaluation pitfalls and process lessons from both rounds, each tied to
what actually happened. Most of them were learned the hard way: in each
round, the first claimed improvement rested on an evaluation error that
only an independent review caught.

## Evaluation pitfalls

### Every claimed win had a bug a reviewer caught

- Round 1's first recommendation (recall "78% to 96%") rested on a model
  reset that did not clear streaming state, a playback scale that was
  ignored, and a cold-start shortfall counted as gain. Most of the headline
  gain was clips the tablets already caught
  ([round 1 baselines](round-1-baselines.md#what-the-review-changed)).
- Track C's "one configuration beats stock on dev" came from pairing fold
  models' recall with a different model's false accepts
  ([round 1 training](round-1-training.md#the-evaluation-bug)).
- Round 2's apparent domain shortcut, and part of `E4`'s cold recall, came
  from a loss that rewarded the model's warm-up transient
  ([round 2 method](round-2-method.md#the-cause-a-cold-start-training-bug)).

In each case the author had already written the report and its tests. The
reviewer found the problem by re-deriving a number a different way:
replaying the same clip twice, computing false accepts from the fold
models, testing on clips from the other wake word.

### Streaming state leaks easily

A streaming model carries state between calls. TFLite's
`reset_all_variables()` did not clear it; the harness had to recreate the
interpreter for every clip (round 1), and Track C's cropping hit the same
problem separately. The symptom is that the same clip scores differently
depending on what was replayed before it. A determinism test (rebuild a
cache twice, compare) now guards it.

### Cold start is not the tablet

A tablet has been listening for hours; a replay starts from nothing. Cold
replay under-counts wakes at strict settings (84% against the tablets'
91%), and a model can learn to exploit the warm-up transient. Round 2
reported cold and primed replay side by side and added a cold-start
battery (silence and speech from a fresh state, plus a check that nothing
fires in the first 33 inferences).

### Compare like with like

- A trained model has no recorded tablet scores, so compare it with stock
  replayed the same way, never with the tablets' recorded behaviour.
- Report false accepts from the same model that produced the recall. A
  fold model and the all-folds model are separate training runs; "a dev
  result says how well the recipe does, not how well the exact file you
  would deploy does". Round 2 checked that the all-folds file's false
  accepts matched the fold mean before shipping it.
- Give the baseline the same freedom as the candidate. Re-biasing the
  stock openWakeWord classifier with no training matched Track B's trained
  recall; Track C had to beat stock tuned on the same grid, not stock as
  configured.
- Model the tablet's arithmetic exactly. Round 2 measured that the stock
  model's float graph differs from its int8 graph by more than the firing
  margin, which is why it trained through an exact fixed-scale replica.

### Selection bias decides what a number can mean

Every clip was selected by the stock model. Recall on them is recall on
recorded clips; household no clips are stock's own mistakes, so any other
model looks better on them by construction (Track C's household false
wakes looked 5-30 times better than stock, while on public read speech its
models false-fired 2.5-6.0 times an hour against stock's 0.67). Only long public audio gave an unbiased false-accept rate,
and even that is not household audio. Engines could not be ranked at all.

### A secondary metric can be circular

The owner required a row without uncertain clips. It was useful (it showed
that every trained model's remaining losses sat in those clips) but
circular for openWakeWord, because the combined judge includes a stock
openWakeWord vote. Both round 1 training reviews found the row missing from
the first draft.

### Calibrate, and check the operating range

Uncalibrated trained classifiers false-accepted 25-114 times an hour on
general audio. Calibrated ones could still be unusable: logits too wide
made Kiosk Satellite's Fine-tune slider do nothing and starved
Wakewright's near-miss capture (Track B, fixed with τ = 3), and bimodal
scores did the same to round 2's `E4` (fixed with τ = 2). A model is not
deployable until its slider moves recall and its near-miss band captures
clips.

### Test the whole path before offering an option

Two-slot setups scored best in both round 1 tracks and were first offered
as options. Reviews found in Kiosk Satellite's and Wakewright's source that
a second model id reports a different phrase and breaks Wakewright's
judging. Upload paths and the reload-on-overwrite behaviour were also
wrong in first drafts until checked against source.

### Pick checkpoints on what fails in the field

Track C's trainer kept the checkpoint with the best score on synthetic
clips and ambient audio, which never tests read speech; with a constant
learning rate that choice swung between runs, and every retrained model
false-fired on "lek" sounds in ordinary words. Round 2 used a fixed
schedule with the final averaged weights and no checkpoint selection on
the scored fold.

### Small numbers need intervals and paired tests

The holdout had 15 near misses and 13 Office yes clips. Round 2's plan
reviewer showed the remaining headroom was 2-4 clips and that 2.00 FA/h on
4.5 hours is 9 events, so round 1's success criterion could not be won
honestly. Round 2 used paired differences on the same clips with
group-bootstrap intervals, Poisson intervals on false accepts, and nearly
50 hours of locked public audio.

### Holdouts wear out

Round 1 opened its holdout twice (once for the flawed report); Track C
needed a second look because of its bug; round 2 used it a third time
after designing around its failures. Each extra look was disclosed. Round
2's genuinely clean test was new clips exported only after the plan was
committed, and even that is small (49 yes clips).

## Process lessons

- **Independent review, by a different model family, before building on
  anything.** It caught every bug above. Reviews were asked to break a
  result, not to confirm it.
- **Pre-register, run once, disclose every extra look.** Track B
  pre-registered its holdout settings; Track C committed a holdout plan
  before scoring; round 2 committed its final plan, operating points and
  win criterion before exporting new clips, and logged every unlock.
- **A single good seed proves nothing.** Track C's rule required a
  configuration's seeds to beat stock; its apparent 17-29 point seed spread
  turned out to be the evaluation bug, not training noise.
- **A reviewer can be overruled with a stated condition.** Round 1 kept
  Track C against the plan reviewer's advice, on condition that it beat the
  tuned stock model on the holdout; it did not, and was not recommended.
- **Prose drifts from tables.** Track C's tables reproduced exactly from
  code while its summary text contradicted them. Regenerate tables from
  code and recheck the prose against them.
- **Soften claims to what the evidence supports.** The round 2 reviewer
  removed "decisive win", corrected a ratio, moved the unfavourable cold
  holdout numbers into the headline, and downgraded one live false wake
  from "strong" to "weak preliminary" evidence.
- **State reproducibility limits.** GPU nondeterminism and unseeded batch
  order mean no retrained model can be reproduced bit for bit.
- **Use the data that has not been touched.** The "Stop" clips were never
  trained on, came from the same rooms and microphones, and settled the
  shortcut question within the hour.
- **Agents stop; a written ledger lets them resume.** On the first day a
  usage limit stopped the orchestrator and workers for about two hours; a
  replacement agent from another family stalled on a permission prompt and
  changed nothing. The work resumed from the ledger. In round 2 a worker's
  background wait was lost and had to be noticed and restarted.
- **Keep scratch out of shared repositories, and stage only your own
  files.** One phase's commit swept up another track's files before the
  tracks staged only their own paths. No audio or model was ever
  committed.
