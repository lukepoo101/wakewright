# Open questions and next steps

What is still unknown after both rounds, and what would answer it. The
deployed model is `E5_clean_soup_tau2` at the high-recall setting
([deployment](deployment.md)).

## Unknown

- **The deployed model's household false-wake rate.** Public audio gives
  0.89 FA/h at the deployed setting (Role 4B), but the only household
  evidence is about 7 tablet-hours of the earlier `E4` model with one false
  wake. Nothing recorded since the swap to `E5` at 2026-12-06 20:53 UTC has
  been analysed.
- **Conversational false wakes.** On read speech the round 2 model
  false-fires about 3.5 times as often as the stock model at its old
  setting at the balanced point, and about 7.5 times as often at the
  deployed high-recall point (0.98 against 0.13 an hour on Role 4B
  speech).
- **Absolute miss rates.** Every clip so far was selected by a model
  scoring at least 75% of its cutoff. An "Alexa" that scored lower left no
  trace, under stock or under the new model.
- **The uncertain clips.** The round 2 model's (and round 1's retrained
  models') remaining holdout losses are all among the 15 clips the judges
  disagreed on; 6 of those 15 are Office's. Whether those clips contain "Alexa" is
  unknown, and the owner has ruled out relabelling them by hand.
- **Office.** Dev Office recall was 89.8% against stock's 96.3% (36
  clips), old-holdout Office 76.9% (13 clips, all misses uncertain), and
  false accepts rise on Office-like low-passed audio. The fresh set (12 of
  12 Office yes clips caught) is too small to settle it.
- **The tablets' Kiosk Satellite version**, and whether any has the energy
  gate or noise suppression on. All behaviour here was read from source at
  one commit, and the offline runtime differs from the tablets'.
- **Bedroom's zero gaps and the clipping** found in the audio audit: their
  causes, and whether lowering gain on Kitchen and Office helps.
- **Remote access to the GPU PC.** Access set up from the dev VM for the
  training work is still in place; whether to keep it is an open question
  for the owner.
- **Whether the cached probabilities reproduce the final results.** The
  final reviewer verified the report against the results file but could
  not recompute the results from the caches.

## Next steps

In rough order of value:

1. **Measure the deployed model in the field.** Collect a week or more of
   clips under `E5` at 0.58 and look at fired no clips (false wakes per
   tablet-day, by tablet and by what was playing) and at near misses.
   Remember these clips are selected by `E5`, not stock, so compare them
   with clips from before 17:13 UTC (Office) or 17:15 UTC (Kitchen and
   Bedroom) on 2026-12-06 only with care.
2. **If conversational false wakes appear,** switch to the low-FA or
   balanced manifest ([deployment](deployment.md#manifests-and-cutoff-maths)):
   upload it as `alexa.json` and restart the apps.
3. **Record "Alexa" without the gate** (for example collection sessions at
   Fine-tune +10 where wakes fail, or deliberate takes through the tablet's
   own audio path) to get an unbiased positive set and real miss rates.
   Both the survey and the plan reviewer recommended this; the owner
   declined extra collection sessions in round 1.
4. **Record long household negative audio** that stays on the owner's
   machines, so false accepts can be measured on household sound rather
   than public corpora.
5. **Fix the Office low-pass cost**: pass positives through the same
   3.4 kHz low-pass table at the same rate as the negatives, and check
   Office recall and low-passed false accepts.
6. **Add read speech rich in "lek" and "lex" sounds as hard negatives**,
   and choose operating points on held-out real clips plus long read-speech
   and TV audio.
7. **Retrain round 2 on the new clips.** Round 2 trained on dev only; the
   holdout week and everything since is unused for training. A rerun must
   keep a fresh, untouched test period.
8. **Make two slots usable**, if wanted: Wakewright would need to map a
   second model id back to "Alexa" before a stock-or-candidate pair could be
   deployed. Both rounds measured pairs scoring highest on recall.
9. **Check the uncertain clips some other way** than the owner's ear (the
   owner ruled out relabelling): for example more or different judges, then
   re-rank models on them.

If a retrain from scratch is ever tried again, round 1's
[Track C](round-1-training.md#verdict-and-why-it-fell-short) lists what
to change: checkpoint selection on real clips and long speech, a decaying
learning rate, sound-alike negatives from read speech, and measuring the
exact file that ships (or deploying a fold-model ensemble).

## Not tried

- vsWakeWord manifest edits (relaxed gates, extra phoneme targets): the
  only training-free lever for that engine; untested, and its licence
  forbids distributing modified models.
- An openWakeWord classifier warm-started from stock with weight decay,
  seed ensembles, architecture search or speaker-adapted heads.
- A combined three-seed microWakeWord file from a community trainer.
- Context-aware sensitivity (for example lowering Fine-tune while media
  plays, through Home Assistant), suggested by the plan reviewer.
- A two-branch model inside one file (to get two operating points from
  one slot): the round 2 plan reviewer pointed out that one output cannot
  reproduce two cutoffs and windows and would inherit both branches' false
  accepts, so it was not built.
- Leave-one-tablet-out evaluation, also suggested; not found in the
  records.
