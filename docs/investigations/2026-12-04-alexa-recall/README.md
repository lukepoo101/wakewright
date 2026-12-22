# Reducing missed "Alexa" wake words

Two rounds of work, from 2026-12-04 to 2026-12-06, on how to make three
[Kiosk Satellite](../../kiosk-satellite.md) tablets (Office, Kitchen and
Bedroom) miss fewer "Alexa" wake words, using the clips Wakewright had
collected from them. Start here; the pages linked at the end hold the
detail.

## The question

The owner asked for fewer **missed** wake words. False wakes (the tablet
waking when nobody said "Alexa") mattered less, because more wakes also
means more clips for Wakewright to collect. The owner offered a Windows PC
with a GPU for training. One rule held throughout: clips are household
voice recordings, so they could be copied to the dev VM (where Wakewright's
data and the experiments live) and to the GPU PC, and never to any cloud
service or external API.

## The answer in brief

- **Where it started.** The tablets ran Kiosk Satellite's bundled
  microWakeWord `alexa` model at the "Very sensitive" setting, mostly
  with Fine-tune +3 (Office was at 0 by the time of round 2). On clips Wakewright had recorded and its judges said
  contained "Alexa", the tablets woke on 91% in the development period and
  87% in the final week; the rest were near misses. Clips only exist when
  the tablet's model nearly or actually fired, so these are not absolute
  miss rates ([background](background.md#selection-bias)).
- **Round 1, settings alone.** Turning the tablets' sensitivity up
  (Fine-tune +10), or uploading a copy of the stock model with a lower
  cutoff in its manifest, raised recall on those clips to about 97-98%.
  The cost was roughly twice as many false wakes, and public-audio false
  accepts rising from 0.89 to 1.56 an hour
  ([round 1 baselines](round-1-baselines.md)).
- **Round 1, training.** A new openWakeWord classifier and 39
  microWakeWord models retrained from scratch did not beat the settings
  change. They lost recall in the final week and false-fired on ordinary
  speech ([round 1 training](round-1-training.md)). Nothing was deployed in
  round 1.
- **Round 2, fine-tuning the stock model in place.** Training the stock
  model's own weights, written back into a byte-for-byte copy of its file,
  produced `E5_clean_soup_tau2`. In a pre-registered one-shot evaluation it
  had clearly higher recall than the stock model at the same public
  false-accept rate. At the recommended balanced setting (0.65), against
  round 1's tuned settings it had 2.4-3.6 times fewer false accepts on
  49.5 hours of public audio and higher recall on clips the judges agreed
  on; on all labels its recall in the old holdout week was 0.6-3.5 points
  lower, with intervals spanning zero. At that setting it false-fires about
  3.5 times as often as the old stock setting on read speech. At the
  deployed high-recall setting (0.58) the overall gain over tuned stock is
  smaller, 1.3-2.0 times fewer false accepts with intervals overlapping
  Fine-tune +10's, and read-speech false accepts are about 7.5 times the
  old stock setting's (0.98 against 0.13 an hour)
  ([round 2 method](round-2-method.md),
  [final evaluation](round-2-final-evaluation.md)).
- **What runs now.** Since 2026-12-06 20:53 UTC all three tablets run
  `E5_clean_soup_tau2` with the **high-recall** manifest (effective
  cutoff 0.58), not the balanced one the report recommended (0.65). The
  owner asked for the fixed model at high recall; no reason was recorded
  with that instruction. (At the start of the investigation the owner had
  said missed wake words concerned them more than false wakes for now.)
  No field data from after that change has been analysed
  ([deployment](deployment.md)).

## What is deployed now

| Item             | Value                                                                                                    |
| ---------------- | -------------------------------------------------------------------------------------------------------- |
| Tablets          | Office, Kitchen and Bedroom, all three                                                                   |
| Engine           | microWakeWord, custom model with id `alexa` (replaces the bundled one)                                   |
| Model file       | `alexa.tflite`, 55,856 bytes, SHA-256 `d0b31c3ada927e7caf25949746e8bf3c9c75c437f48354614c9d7a2baf0eadaf` |
| Manifest         | high-recall: `probability_cutoff` 0.644, `sliding_window_size` 5, uploaded as `alexa.json`               |
| Tablet settings  | wake word sensitivity Very sensitive, Fine-tune 0 on every tablet                                        |
| Effective cutoff | 0.644 × 0.90 = 0.58 (0.547 while the tablet plays audio)                                                 |
| Since            | 2026-12-06 20:53:57 UTC; checksums verified on each tablet, each app restarted 20:54 UTC                 |
| Rollback         | delete the custom `alexa` model on the fleet leader ([deployment](deployment.md#rollback))               |

Between 17:13 and 20:53 UTC the same day the tablets ran an earlier
round 2 model, `E4_pos2` soup, which still had a training bug; see
[deployment](deployment.md#history).

## Results summary

Recall here is the share of recorded clips judged to contain "Alexa" that
the model would wake on, replayed offline. "Old holdout" is the final week
of round 1's data (114 yes clips), looked at for the third time in the
final evaluation. "Fresh" is 49 yes clips collected after round 1, never
used before the final evaluation. "Clear only" leaves out the 15 holdout
clips the judges were uncertain about. Public false accepts per hour
(FA/h) come from 4.5 hours (round 1's set) and 49.5 hours (round 2's
locked set) of public audio that no model trained on. "Cold" replay
starts each clip from a fresh model state. Every row uses the same replay
code; the tablets' own recorded behaviour is in
[round 1 baselines](round-1-baselines.md#starting-point).

| Model and setting (effective cutoff / window)               | Old holdout recall, cold | Clear only | Fresh recall, cold | FA/h, 4.5 h | FA/h, 49.5 h (95% CI) |
| ----------------------------------------------------------- | ------------------------ | ---------- | ------------------ | ----------- | --------------------- |
| Stock, as configured before (0.756 / 5)                     | 84.8%                    | 84.5%      | 89.1%              | 0.89        | 0.55 (0.36-0.79)      |
| Stock, Fine-tune +10 (0.630 / 5)                            | 95.3%                    | 94.9%      | 98.0%              | 1.56        | 1.15 (0.87-1.49)      |
| Stock, round 1 manifest (0.600 / 5)                         | 96.5%                    | 96.0%      | 98.6%              | 1.56        | 1.39 (1.08-1.76)      |
| Stock, round 1 best manifest (0.640 / 1)                    | 98.2%                    | 98.0%      | 100.0%             | 2.00        | 1.74 (1.39-2.14)      |
| Round 1 best retrained microWakeWord                        | 89.5-93.9%               | 97.3-100%  | not run            | 2.00-8.22   | not run               |
| Round 2 `E5_clean_soup_tau2`, low-FA (0.720 / 5)            | 93.3%                    | 100.0%     | 99.3%              | 0.00        | 0.22 (0.11-0.40)      |
| Round 2 `E5_clean_soup_tau2`, balanced (0.650 / 5)          | 94.7%                    | 100.0%     | 100.0%             | 0.44        | 0.48 (0.31-0.72)      |
| **Deployed**: `E5_clean_soup_tau2`, high-recall (0.580 / 5) | 95.6%                    | 100.0%     | 100.0%             | 0.89        | 0.89 (0.65-1.19)      |

Read with these caveats:

- The fresh set is small (49 yes clips, only 2 of them near misses), so
  100% has an exact 95% lower bound of about 92.7%.
- Every recorded clip was selected by the stock model, which favours stock
  on recall. The household "no" clips are stock's own mistakes, which
  favours any other model on false wakes, so this table leaves them out.
- All of the round 2 model's misses in the old holdout are among the 15
  clips the judges disagreed on; 6 of those 15 clips are from Office.
- Public audio is not household audio. The real household false-wake rate
  of the deployed model is unknown.

## Pages

1. [Background](background.md): the clips, the labels, selection bias,
   and how Kiosk Satellite runs wake word engines and loads custom models.
2. [Round 1: baselines and the replay harness](round-1-baselines.md): the
   dataset, the offline replica of the tablet, what settings alone can do,
   and the review that overturned the first recommendation.
3. [Round 1: training tracks](round-1-training.md): an openWakeWord
   classifier and a microWakeWord retrain from scratch, why both fell
   short, and the evaluation bug a reviewer caught.
4. [Round 2: method](round-2-method.md): fine-tuning the stock model in
   place, the increments, the false alarm about a domain shortcut and the
   cold-start bug behind it; enough to reproduce.
5. [Round 2: final evaluation](round-2-final-evaluation.md): the
   pre-registered one-shot test, every head-to-head table, its caveats,
   and what the reviewer made the report retract.
6. [Deployment and operations](deployment.md): how the models went onto
   the tablets, fleet handling, manifests and cutoff maths, verification,
   rollback.
7. [Lessons](lessons.md): evaluation pitfalls and process lessons, each
   tied to what happened.
8. [Open questions and next steps](open-questions.md).
9. [Where things are](artefacts.md): the published training code in
   [`code/`](code/README.md), and the models, data and evaluation harness
   kept on the owner's machines.

## Terms

- **microWakeWord**, **openWakeWord**, **vsWakeWord**: the three wake word
  engines Kiosk Satellite can run. Only one is active on a tablet at a
  time. The tablets ran microWakeWord throughout.
- **Cutoff** (threshold): the score at which a model fires. The
  **effective cutoff** is what the tablet uses after scaling the
  manifest's `probability_cutoff` by its sensitivity setting
  ([background](background.md#sensitivity-and-cutoff-maths)).
- **Window**: `sliding_window_size`, how many consecutive model outputs
  are averaged into the score. "0.650 / 5" means effective cutoff 0.650,
  window 5.
- **Fired** clip: the tablet woke. **Near miss**: the score reached 75% of
  the cutoff and fell back without firing.
- **Yes** and **no** clips: Wakewright's combined judging outcome said the
  clip does or does not contain "Alexa" ([labels](background.md#labels)).
- **Recall**: the share of yes clips a model would wake on.
  **Rejection**: the share of no clips it would not wake on.
- **FA/h**: false accepts per hour on long public audio replayed
  continuously, with a 2-second cooldown after each wake.
- **Dev** and **holdout**: round 1's first 20 days (development, in four
  chronological folds) and its last 7 days (held out for final checks).
- **Out of fold (OOF)**: each dev clip scored by a model that did not train
  on its fold.
- **Replay**: re-scoring a clip offline with a replica of the tablet's
  pipeline. **Cold** replay starts from a fresh model state; **primed**
  replay first feeds 1.5 seconds of other audio, closer to a tablet that
  has been listening for hours.
