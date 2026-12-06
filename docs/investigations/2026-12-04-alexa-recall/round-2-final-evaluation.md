# Round 2: final evaluation

The one-shot test of round 2's candidate against every stock bar, run on
2026-12-06 between 19:39 and 19:44 UTC. How the candidate was built is in
[round 2 method](round-2-method.md).

## What was pre-registered

Committed at 19:32 UTC (`round2/FINAL_PLAN.md`, commit `9f99896`), before
any new clip was exported or any locked set opened.

**Candidate:** `E5_clean/soup_tau2/fall/alexa.tflite` (the all-folds,
three-seed soup with τ = 2), SHA-256
`d0b31c3ada927e7caf25949746e8bf3c9c75c437f48354614c9d7a2baf0eadaf`,
55,856 bytes, 45 operations, one XNNPACK partition with only `QUANTIZE`
outside it, no `SPLIT_V`, input `[1,3,40]` int8, output `[1,1]` uint8
with scale 1/256 and zero point 0.

**Three operating points**, one file, window 5, chosen on dev out of fold
and Role 3 only:

| Label       | Role 3 budget | Effective cutoff / window | Manifest at Very +3 (scale 0.84) | Manifest at Very, Fine-tune 0 (scale 0.90) | Dev cold / primed recall (clear only) | Role 3 FA/h, fold mean (all-folds file) |
| ----------- | ------------- | ------------------------- | -------------------------------- | ------------------------------------------ | ------------------------------------- | --------------------------------------- |
| Primary     | ≤ 1.0         | 0.65 / 5                  | 0.774                            | 0.722                                      | 97.6% / 97.2% (99.5%)                 | 0.90 (0.90)                             |
| Low-FA      | ≤ 0.5         | 0.72 / 5                  | 0.857                            | 0.800                                      | 97.1% / 96.5% (99.2%)                 | 0.43 (0.40)                             |
| High-recall | ≤ 1.5         | 0.58 / 5                  | 0.691                            | 0.644                                      | 98.3% / 98.2% (99.5%)                 | 1.48 (1.35)                             |

**Reference:** the `E4_pos2` soup already running on the tablets (SHA-256
`60aa649d03375be50027eb31d0a5b556bc122b799bb439afdac9026605fb0c58`), at
its live 0.67 / 5 and two dev points.

**Stock bars**, on the same cold and primed footing: round 1's fixed
settings (current 0.756 / 5; Fine-tune +10 0.630 / 5; round 1 manifest
0.600 / 5, exactly 0.59976; round 1 grid best 0.640 / 1) and stock
calibrated on Role 3 by the same rule (≤ 0.5: 0.950 / 1; ≤ 1.0:
0.820 / 3; ≤ 1.5: 0.770 / 1).

**Sets:**

- **Old holdout**: round 1's final week, 114 yes (99 clear, 15
  uncertain; 99 fired, 15 near misses) and 247 no clips. This is a third
  look: round 1 opened it twice, and round 2's design used round 1's
  analysis of its failures (Office, uncertain clips).
- **Fresh** (`fresh_stock`): every clip not in round 1's table captured
  between 2026-12-04 15:15:50 UTC (60 s after the old holdout's last clip)
  and 2026-12-06 17:13:10 UTC (the first deployment of `E4`). Pristine:
  the owner had declared these sealed, and no clip after round 1 was used
  for training.
- **Live E4** (`live_e4`): clips recorded after `E4` went onto each
  tablet. Selected by `E4`, so a separate population, reported apart.
- **Role 4A** (round 1's 4.5-hour stream) and **Role 4B** (49.52 hours),
  both locked.

**Win criterion:** either (a) recall at least as high as tuned stock on
both the old holdout and the fresh set, all labels and clear only, cold
and primed, with paired bootstrap intervals and per-tablet rows, at
clearly lower public FA/h on both Role 4A and 4B; or (b) clearly higher
recall at no higher public FA/h. Plus clean deployability: the model
check passes, 45 operations, one partition, a usable slider and a working
near-miss band. Household no-clip rejection is reported only as a
diagnostic, because stock selected those clips.

## How "one shot" was checked

The evaluation wrote 13 entries to an append-only unlock ledger between
19:39:14 and 19:44:19 UTC: 7 stock bars, 3 `E5` points and 3 `E4` points.
The lock is advisory (the final script writes its own entries, and helpers
accept the unlock flag without logging), so the reviewer checked file
times independently: plan commit 19:32:49, fresh export 19:35, evaluation
caches 19:36:59-19:44:16, results 19:44:28, and no non-stock cache of a
locked set older than the plan. A test now requires exactly 13 entries.
The reviewer could not recompute metrics from the cached probabilities
(that needs the unlock flag, which a permission guard blocked), so the
report was checked against the results file but the results file was not
recomputed from the caches.

## The fresh export

165 clips not in round 1's table, with no overlap and nothing excluded at
the boundaries:

- **Fresh**: 148 clips from 2026-12-04 16:10 UTC to 2026-12-06 17:12 UTC
  (49 hours, 5.91 tablet-days). 134 microWakeWord "Alexa" clips: 49 yes
  (46 clear, 3 uncertain; 47 fired, 2 near misses), 84 no, 1 with score 0;
  49 recorded during playback. Bedroom 4 yes / 18 no, Kitchen 33 / 25,
  Office 12 / 41. Recorded thresholds 0.711 (37 clips), 0.756 (43), 0.765
  (12) and 0.810 (42).
- **Live E4**: 17 clips from 17:15 to 19:34 UTC (13 "Alexa").

## Results

Cold replay uses 3 offsets; primed uses 3 offsets × 3 primes. Rejection is
household no-clip rejection, which favours non-stock models by
construction.

### Headline

| Model and setting (effective cutoff / window)  | Dev recall, cold / primed    | Old holdout, cold / primed | Old holdout, clear only | Fresh, cold / primed | Role 4A FA/h (events) | Role 4B FA/h [95% CI] (events) | Rejection, fresh / old holdout (cold) |
| ---------------------------------------------- | ---------------------------- | -------------------------- | ----------------------- | -------------------- | --------------------- | ------------------------------ | ------------------------------------- |
| **`E5`, primary 0.650 / 5**                    | 97.6% / 97.2%                | 94.7% / 94.7%              | 100.0% / 100.0%         | 100.0% / 100.0%      | 0.44 (2)              | 0.48 [0.31-0.72] (24)          | 86.1% / 93.7%                         |
| `E5`, low-FA 0.720 / 5                         | 97.1% / 96.5%                | 93.3% / 93.3%              | 100.0% / 100.0%         | 99.3% / 99.8%        | 0.00 (0)              | 0.22 [0.11-0.40] (11)          | 92.9% / 95.8%                         |
| `E5`, high-recall 0.580 / 5 (deployed)         | 98.3% / 98.2%                | 95.6% / 95.4%              | 100.0% / 100.0%         | 100.0% / 100.0%      | 0.89 (4)              | 0.89 [0.65-1.19] (44)          | 82.5% / 89.3%                         |
| `E4_pos2` soup, live 0.670 / 5 (bug not fixed) | 98.1% / 97.4% (at 0.750 / 5) | 95.0% / 94.6%              | 100.0% / 100.0%         | 100.0% / 100.0%      | 0.22 (1)              | 0.28 [0.15-0.47] (14)          | 88.9% / 90.0%                         |
| Stock, current 0.756 / 5                       | 84.2% / 80.0%                | 84.8% / 80.4%              | 84.5% / 80.6%           | 89.1% / 84.6%        | 0.89 (4)              | 0.55 [0.36-0.79] (27)          | 55.2% / 56.1%                         |
| Stock, Role 3 matched ≤ 1.0, 0.820 / 3         | 87.6% / 84.7%                | 87.4% / 85.5%              | 86.9% / 85.3%           | 92.5% / 89.3%        | 0.67 (3)              | 0.50 [0.33-0.75] (25)          | 57.5% / 58.0%                         |
| Stock, Fine-tune +10, 0.630 / 5                | 95.2% / 92.2%                | 95.3% / 92.2%              | 94.9% / 92.1%           | 98.0% / 96.8%        | 1.56 (7)              | 1.15 [0.87-1.49] (57)          | 25.8% / 26.0%                         |
| Stock, round 1 manifest, 0.600 / 5             | 96.0% / 93.5%                | 96.5% / 94.2%              | 96.0% / 93.8%           | 98.6% / 97.1%        | 1.56 (7)              | 1.39 [1.08-1.76] (69)          | 20.2% / 20.1%                         |
| Stock, round 1 grid best, 0.640 / 1            | 98.1% / 97.1%                | 98.2% / 96.3%              | 98.0% / 95.7%           | 100.0% / 99.1%       | 2.00 (9)              | 1.74 [1.39-2.14] (86)          | 14.7% / 14.0%                         |
| Round 1 best retrained microWakeWord           | 94.6-98.9%                   | 89.5-93.9%                 | 97.3-100.0%             | not run              | 2.00-8.22             | not run                        |                                       |

The `E4` dev column is its 0.750 / 5 point; its other columns are at its
live 0.670 / 5. Playback cutoffs for the primary point were evaluated at
the Fine-tune +3 ratio (0.6113) rather than Fine-tune 0's (0.6137), a
0.0024 difference.

### Public audio, by stream

Role 4A (4.5 hours; FA/h per stream, then all):

| Model, setting  | Speech | TV-like | Music | Noise | All [95% CI]     | Events |
| --------------- | ------ | ------- | ----- | ----- | ---------------- | ------ |
| `E5` 0.650 / 5  | 1.33   | 0.00    | 0.00  | 0.00  | 0.44 [0.05-1.61] | 2      |
| `E5` 0.720 / 5  | 0.00   | 0.00    | 0.00  | 0.00  | 0.00 [0.00-0.82] | 0      |
| `E5` 0.580 / 5  | 2.00   | 0.00    | 1.00  | 0.00  | 0.89 [0.24-2.28] | 4      |
| `E4` 0.670 / 5  | 0.67   | 0.00    | 0.00  | 0.00  | 0.22 [0.01-1.24] | 1      |
| `E4` 0.750 / 5  | 0.00   | 0.00    | 0.00  | 0.00  | 0.00 [0.00-0.82] | 0      |
| `E4` 0.500 / 3  | 2.67   | 1.00    | 0.00  | 0.00  | 1.11 [0.36-2.59] | 5      |
| Stock 0.756 / 5 | 0.67   | 1.00    | 1.00  | 1.00  | 0.89 [0.24-2.28] | 4      |
| Stock 0.630 / 5 | 0.67   | 3.00    | 2.00  | 1.00  | 1.56 [0.63-3.21] | 7      |
| Stock 0.600 / 5 | 0.67   | 3.00    | 2.00  | 1.00  | 1.56 [0.63-3.21] | 7      |
| Stock 0.640 / 1 | 0.67   | 4.00    | 3.00  | 1.00  | 2.00 [0.91-3.80] | 9      |
| Stock 0.950 / 1 | 0.67   | 0.00    | 0.00  | 1.00  | 0.44 [0.05-1.61] | 2      |
| Stock 0.820 / 3 | 0.67   | 1.00    | 0.00  | 1.00  | 0.67 [0.14-1.95] | 3      |
| Stock 0.770 / 1 | 0.67   | 2.00    | 2.00  | 1.00  | 1.33 [0.49-2.90] | 6      |

Role 4B (49.52 hours; events speech / TV / music / noise):

| Model, setting  | Speech | TV-like | Music | Noise | All [95% CI]     | Events          |
| --------------- | ------ | ------- | ----- | ----- | ---------------- | --------------- |
| `E5` 0.650 / 5  | 0.46   | 0.67    | 0.47  | 0.00  | 0.48 [0.31-0.72] | 7/10/7/0 = 24   |
| `E5` 0.720 / 5  | 0.26   | 0.13    | 0.33  | 0.00  | 0.22 [0.11-0.40] | 4/2/5/0 = 11    |
| `E5` 0.580 / 5  | 0.98   | 1.07    | 0.87  | 0.00  | 0.89 [0.65-1.19] | 15/16/13/0 = 44 |
| `E4` 0.670 / 5  | 0.33   | 0.27    | 0.33  | 0.00  | 0.28 [0.15-0.47] | 5/4/5/0 = 14    |
| `E4` 0.750 / 5  | 0.33   | 0.07    | 0.33  | 0.00  | 0.22 [0.11-0.40] | 5/1/5/0 = 11    |
| `E4` 0.500 / 3  | 0.65   | 0.47    | 0.73  | 0.00  | 0.57 [0.38-0.82] | 10/7/11/0 = 28  |
| Stock 0.756 / 5 | 0.13   | 1.00    | 0.60  | 0.24  | 0.55 [0.36-0.79] | 2/15/9/1 = 27   |
| Stock 0.630 / 5 | 0.26   | 2.20    | 1.07  | 0.95  | 1.15 [0.87-1.49] | 4/33/16/4 = 57  |
| Stock 0.600 / 5 | 0.26   | 2.47    | 1.53  | 1.18  | 1.39 [1.08-1.76] | 4/37/23/5 = 69  |
| Stock 0.640 / 1 | 0.39   | 3.07    | 1.87  | 1.42  | 1.74 [1.39-2.14] | 6/46/28/6 = 86  |
| Stock 0.950 / 1 | 0.07   | 0.20    | 0.13  | 0.00  | 0.12 [0.04-0.26] | 1/3/2/0 = 6     |
| Stock 0.820 / 3 | 0.13   | 0.93    | 0.53  | 0.24  | 0.50 [0.33-0.75] | 2/14/8/1 = 25   |
| Stock 0.770 / 1 | 0.20   | 1.80    | 0.93  | 0.47  | 0.93 [0.68-1.24] | 3/27/14/2 = 46  |

The trade: at 0.650 / 5, `E5` false-fires less than stock's current
setting on TV-like audio (0.67 against 1.00), music (0.47 against 0.60)
and noise (0 against 0.24), and far less than the tuned stock settings,
but **on read speech about 3.5 times as often** (0.46, 7 events, against
0.13, 2 events). The low-FA point brings speech down to 0.26. The reviewer
recomputed all 26 Poisson intervals from the event counts and hours.

### Fresh clips

49 yes and 84 no clips; cold unless stated.

| Model, setting  | Cold recall [95% CI] | Primed | Clear only, cold / primed | Fired kept of 47, cold / primed | Near misses of 2 | Cold rejection | No clips woken of 84, cold / primed |
| --------------- | -------------------- | ------ | ------------------------- | ------------------------------- | ---------------- | -------------- | ----------------------------------- |
| `E5` 0.650 / 5  | 100.0% (degenerate)  | 100.0% | 100.0 / 100.0             | 47.0 / 47.0                     | 2.0 / 2.0        | 86.1%          | 11.7 / 10.1                         |
| `E5` 0.720 / 5  | 99.3% [97.8-100]     | 99.8%  | 99.3 / 99.8               | 46.7 / 46.9                     | 2.0 / 2.0        | 92.9%          | 6.0 / 5.2                           |
| `E5` 0.580 / 5  | 100.0% (degenerate)  | 100.0% | 100.0 / 100.0             | 47.0 / 47.0                     | 2.0 / 2.0        | 82.5%          | 14.7 / 13.9                         |
| `E4` 0.670 / 5  | 100.0% (degenerate)  | 100.0% | 100.0 / 100.0             | 47.0 / 47.0                     | 2.0 / 2.0        | 88.9%          | 9.3 / 7.6                           |
| Stock 0.756 / 5 | 89.1% [84.0-94.7]    | 84.6%  | 89.9 / 85.0               | 42.3 / 40.2                     | 1.3 / 1.2        | 55.2%          | 37.7 / 27.9                         |
| Stock 0.820 / 3 | 92.5% [87.8-97.0]    | 89.3%  | 93.5 / 90.1               | 44.0 / 42.8                     | 1.3 / 1.0        | 57.5%          | 35.7 / 27.0                         |
| Stock 0.630 / 5 | 98.0% [95.2-100]     | 96.8%  | 98.6 / 97.8               | 46.0 / 45.4                     | 2.0 / 2.0        | 25.8%          | 62.3 / 47.2                         |
| Stock 0.600 / 5 | 98.6% [96.5-100]     | 97.1%  | 98.6 / 97.8               | 46.3 / 45.6                     | 2.0 / 2.0        | 20.2%          | 67.0 / 53.0                         |
| Stock 0.640 / 1 | 100.0% (degenerate)  | 99.1%  | 100.0 / 99.0              | 47.0 / 46.6                     | 2.0 / 2.0        | 14.7%          | 71.7 / 59.0                         |

A bootstrap interval with no misses is degenerate; the exact binomial 95%
lower bound for 49 of 49 is about 92.7%, lower with 60-second clustering.

Paired recall difference on the fresh set, primary point minus stock
[95% group-bootstrap CI]:

| Against                      | Cold               | Primed              | Clear only, cold   | Clear only, primed |
| ---------------------------- | ------------------ | ------------------- | ------------------ | ------------------ |
| Role 3 matched 0.820 / 3     | +7.5 [+3.0, +12.2] | +10.7 [+4.4, +17.1] | +6.5 [+2.4, +10.7] | +9.9 [+3.6, +15.8] |
| Fine-tune +10, 0.630 / 5     | +2.0 [+0.0, +4.8]  | +3.2 [+0.4, +6.6]   | +1.4 [+0.0, +3.6]  | +2.2 [+0.0, +4.7]  |
| Round 1 manifest, 0.600 / 5  | +1.4 [+0.0, +3.5]  | +2.9 [+0.4, +6.1]   | +1.4 [+0.0, +3.6]  | +2.2 [+0.0, +4.7]  |
| Round 1 grid best, 0.640 / 1 | +0.0 [+0.0, +0.0]  | +0.9 [+0.0, +2.4]   | +0.0 [+0.0, +0.0]  | +1.0 [+0.0, +2.6]  |

Other examples: low-FA 0.720 / 5 against matched 0.950 / 1, +22.4
[+10.4, +34.0] cold; against 0.640 / 1, -0.7 [-2.2, +0.0] cold. High-recall
0.580 / 5 against matched 0.770 / 1, +2.7 [+0.0, +6.2] cold and +3.9 [+0.9,
+7.4] primed.

### Old holdout (third look)

114 yes and 247 no clips, 2026-11-28 to 2026-12-04.

| Model, setting  | Cold recall [95% CI] | Primed | Clear only, cold / primed | Fired kept of 99, cold / primed | Near misses of 15, cold / primed | Cold rejection | No clips woken of 247, cold / primed |
| --------------- | -------------------- | ------ | ------------------------- | ------------------------------- | -------------------------------- | -------------- | ------------------------------------ |
| `E5` 0.650 / 5  | 94.7% [90.6-98.3]    | 94.7%  | 100.0 / 100.0             | 94.7 / 94.7                     | 13.3 / 13.3                      | 93.7%          | 15.7 / 13.1                          |
| `E5` 0.720 / 5  | 93.3% [88.8-97.1]    | 93.3%  | 100.0 / 100.0             | 93.3 / 93.3                     | 13.0 / 13.0                      | 95.8%          | 10.3 / 8.7                           |
| `E5` 0.580 / 5  | 95.6% [91.8-98.8]    | 95.4%  | 100.0 / 100.0             | 95.0 / 95.0                     | 14.0 / 13.8                      | 89.3%          | 26.3 / 20.2                          |
| `E4` 0.670 / 5  | 95.0% [90.8-98.4]    | 94.6%  | 100.0 / 100.0             | 94.3 / 93.9                     | 14.0 / 14.0                      | 90.0%          | 24.7 / 16.1                          |
| Stock 0.756 / 5 | 84.8% [79.6-89.4]    | 80.4%  | 84.5 / 80.6               | 92.7 / 88.3                     | 4.0 / 3.3                        | 56.1%          | 108.3 / 78.6                         |
| Stock 0.820 / 3 | 87.4% [82.2-92.4]    | 85.5%  | 86.9 / 85.3               | 96.0 / 94.0                     | 3.7 / 3.4                        | 58.0%          | 103.7 / 76.9                         |
| Stock 0.630 / 5 | 95.3% [92.7-97.9]    | 92.2%  | 94.9 / 92.1               | 98.0 / 96.3                     | 10.7 / 8.8                       | 26.0%          | 182.7 / 133.2                        |
| Stock 0.600 / 5 | 96.5% [94.2-98.8]    | 94.2%  | 96.0 / 93.8               | 98.7 / 96.9                     | 11.3 / 10.4                      | 20.1%          | 197.3 / 146.8                        |
| Stock 0.640 / 1 | 98.2% [96.7-99.7]    | 96.3%  | 98.0 / 95.7               | 98.7 / 98.3                     | 13.3 / 11.4                      | 14.0%          | 212.3 / 171.9                        |

Paired recall difference on the old holdout, primary point minus stock:

| Against                      | Cold                  | Primed             | Clear only, cold    | Clear only, primed  |
| ---------------------------- | --------------------- | ------------------ | ------------------- | ------------------- |
| Role 3 matched 0.820 / 3     | +7.3 [+0.8, +13.9]    | +9.3 [+2.8, +15.6] | +13.1 [+8.0, +19.0] | +14.7 [+9.6, +20.6] |
| Fine-tune +10, 0.630 / 5     | **-0.6 [-5.6, +4.0]** | +2.5 [-2.4, +7.5]  | +5.1 [+2.3, +8.6]   | +7.9 [+4.2, +12.3]  |
| Round 1 manifest, 0.600 / 5  | **-1.8 [-6.4, +2.8]** | +0.6 [-4.1, +5.3]  | +4.0 [+1.6, +7.2]   | +6.2 [+3.2, +10.0]  |
| Round 1 grid best, 0.640 / 1 | **-3.5 [-8.1, +0.6]** | -1.6 [-6.4, +3.1]  | +2.0 [+0.6, +3.9]   | +4.3 [+1.6, +7.6]   |

The low-FA point is significantly below 0.640 / 1 on the old holdout,
cold: -5.0 [-9.8, -0.6] (primed -3.0 [-8.3, +2.1]). The high-recall point
against 0.640 / 1 is -2.6 [-6.9, +0.9] cold and -0.9 [-5.6, +3.5] primed;
against Fine-tune +10, +0.3 [-4.4, +4.5] cold.

### Per tablet and uncertain clips

Primary point, cold / primed:

| Set         | Tablet  | Yes / no | Recall           | Rejection    | Stock 0.820 / 3: recall; rejection                                              |
| ----------- | ------- | -------- | ---------------- | ------------ | ------------------------------------------------------------------------------- |
| Fresh       | Bedroom | 4 / 18   | 100.0 / 100.0%   | 94.4 / 98.8% | recall 83.3 / 66.7%; rejection 66.7 / 89.5%                                     |
| Fresh       | Kitchen | 33 / 25  | 100.0 / 100.0%   | 80.0 / 81.3% | recall 94.9 / 92.9%; rejection 54.7 / 66.2%                                     |
| Fresh       | Office  | 12 / 41  | 100.0 / 100.0%   | 86.2 / 87.3% | recall 88.9 / 87.0%; rejection 55.3 / 59.3%                                     |
| Old holdout | Bedroom | 22 / 67  | 95.5 / 95.5%     | 93.0 / 96.5% | recall 80.3 / 74.7%; rejection 56.2 / 77.4%                                     |
| Old holdout | Kitchen | 79 / 100 | 97.5 / 97.5%     | 93.3 / 93.6% | recall 87.3 / 86.2%; rejection 67.3 / 73.7%                                     |
| Old holdout | Office  | 13 / 80  | **76.9 / 76.9%** | 94.6 / 94.6% | recall 100.0 / 99.1%; rejection 47.9 / 55.7% (0.640 / 1 recall: 100.0 / 100.0%) |

On the old holdout, Office at the other points: low-FA 74.4%, high-recall
79.5%, `E4` 74.4%. By recorded threshold, the primary point's old-holdout
recall is 98.2% at 0.711 (57 yes clips), 95.5% at 0.756 (44), 100% at
0.765 (1) and 75.0% at 0.810 (12); on the fresh set it is 100% in every
threshold group.

All six of the primary point's old-holdout misses are among the 15
uncertain yes clips; it catches 9 of those 15 (60%), against 38-58% for
round 1's retrained models. Every clear holdout yes clip (99 of 99) is
caught at all three operating points. Six of Office's 13 holdout yes clips
are uncertain. The fresh set has only 3 uncertain yes clips and 2 near
misses, so it cannot test this weakness (stock 0.640 / 1 also scores 100%
there). On dev, Office was 89.8% against stock's 96.3% (36 clips); on the
fresh set it was 12 of 12.

### Household "Stop" clips

Dev and old-holdout periods together: 60 pure "Stop" clips and 10 that
contain the wake word.

| Model, setting                      | Pure "Stop", cold | Pure "Stop", primed  | With the wake word, cold | With the wake word, primed |
| ----------------------------------- | ----------------- | -------------------- | ------------------------ | -------------------------- |
| `E5` 0.650 / 5                      | 0.0%              | 0.0%                 | 60.0%                    | 78.9%                      |
| `E5` 0.720 / 5                      | 0.0%              | 0.0%                 | 56.7%                    | 62.2%                      |
| `E5` 0.580 / 5                      | 0.0%              | 0.0%                 | 66.7%                    | 84.4%                      |
| `E4` 0.670 / 5                      | 0.6%              | 0.0%                 | 83.3%                    | 75.6%                      |
| `E4` 0.750 / 5                      | 0.0%              | 0.0%                 | 70.0%                    | 73.3%                      |
| `E4` 0.500 / 3                      | **12.2%**         | 0.0%                 | 100.0%                   | 82.2%                      |
| Stock 0.756 / 5                     | 0.0%              | 0.0%                 | 50.0%                    | 44.4%                      |
| Stock 0.630, 0.600, 0.640 and 0.770 | 1.7% each         | 1.7% (1.5% at 0.630) | 50.0-53.3%               | 46.7-51.1%                 |
| Stock 0.950 / 1 and 0.820 / 3       | 0.0%              | 0.0%                 | 43.3% / 50.0%            | 32.2% / 42.2%              |

### Clips recorded while `E4` was live

From 17:13-17:15 to 19:34 UTC: about 2.4 hours of wall time, 6.99
tablet-hours assuming all three tablets listened throughout (Bedroom
recorded nothing). 13 "Alexa" clips: 9 fired yes (6 clear, 3 uncertain),
1 fired no (a false wake), 1 fired with score 0 (truth unknown), 2 near-miss
no. That is about 3.4 false wakes per tablet-day from one event (95% CI
0.004-0.80 per tablet-hour): weak preliminary evidence only. The 55,856-byte
patched file loaded and ran on the tablets; `E5` has the same graph,
operations and partition.

Replayed, on the 12 labelled clips: `E5` at 0.650 / 5 caught 9 of 9 cold
(97.5% primed); at 0.580 / 5, 100% cold and primed; stock at 0.756 / 5
caught 14.8% cold and none of the 6 clear wakes; stock at 0.640 / 1,
66.7%. `E4` selected these clips, so this favours `E4` and `E5` the way
the fresh set favours stock. It shows these are wakes stock would have
missed; it is not an unbiased recall estimate.

## Verdict against the criterion

| Comparison                                                       | Result                                                                                                                                                                                                                                                                                                                                                            |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Against stock current (0.756 / 5) and Role 3 matched (0.820 / 3) | **Pass**, clause (b): clearly higher recall (fresh +7.5 cold, +10.7 primed against matched; old holdout +7.3 / +9.3) at no higher public FA/h (Role 4A 0.44 against 0.67 / 0.89; Role 4B 0.48 against 0.50 / 0.55, overlapping intervals).                                                                                                                        |
| Against tuned stock (Fine-tune +10, round 1 manifest, 0.640 / 1) | **Pass** for the primary point on Role 4B FA/h (2.4-3.6 times lower, non-overlapping intervals), on the fresh set (point estimates +0.0 to +3.2, intervals reaching down to 0) and on clear old-holdout clips (all paired intervals above 0). **Mixed** on all-labels old-holdout recall, cold: point estimates -0.6, -1.8 and -3.5 points, intervals spanning 0. |
| Deployability                                                    | **Pass**: model check clean with all four manifests, 45 operations, one partition, no `SPLIT_V`, slider spans 7.9 points, near-miss band 41-54%.                                                                                                                                                                                                                  |

The report's verdict after review: a clear win over stock at matched
false-accept rates, and a major public false-accept reduction (2.4-3.6
times on Role 4B) against round 1's tuned stock bars, with statistically
indistinguishable all-labels recall and higher clear-label recall.

## What the reviewer made the report retract

The final review (by an agent from a different model family) first gave
a conditional pass with four blockers, all in the report's text; no
number was re-run. After the fixes it passed with none.

- **"Decisive win" removed.** Replaced by the clause-by-clause verdict
  above, with the cold all-labels holdout shortfalls (-0.6, -1.8, -3.5) in
  the headline, the low-FA point's significant -5.0 against 0.640 / 1
  stated, the 9 of 15 uncertain-clip result stated, and the fact that the
  fresh set cannot test that weakness. Headline bullets lead with cold
  numbers.
- **"3.0-3.6 times lower" corrected to 2.4-3.6** (1.15 / 0.48); Role 4B
  stated as 49.52 hours (the plan said 49.65, an erratum); the near-miss
  band made consistent at 41.2-54.1% (an earlier "45-54%" removed).
- **Unsupported round 1 claims removed**: a crash risk on Android and a
  "training/serving quantisation mismatch" had no source;
  "blew past the 2.0 FA/h budget (2.0-8.2)" became "4 of 7 over budget,
  2.2-8.2".
- **False-accept comparisons with stock current softened** from "cutting
  FA in half" and "well below" to "no higher than", with event counts and
  overlapping intervals; the read-speech increase (about 3.5 times) stated
  plainly and made the first limitation.
- Also applied: disclose that raw outputs are git-ignored and the lock is
  advisory; footnote the degenerate 100% interval; "±0.02 precision"
  became "single-event resolution"; the live window described with its
  Poisson interval, assumed tablet-hours and the unknown score-0 clip;
  "strong evidence" for the live false-wake rate downgraded to "weak
  preliminary evidence"; "directly disproves" a domain shortcut softened
  to "is evidence against"; the primed range on "Stop" clips that
  contain the wake word
  widened to include 62.2%; the case for replacing `E4` reframed around
  operability, since `E4` has fewer Role 4B false accepts at equal recall
  (14 events against 24).

## Limitations stated in the report

1. **Read speech**: about 3.5 times stock current's FA/h on Role 4B (0.46
   against 0.13; Role 4A 1.33 against 0.67). The low-FA point lowers it to
   0.26. Watch for conversational false wakes.
2. **Office low-pass**: Role 3 FA/h rises on 3.4 kHz low-passed audio. On
   real Office audio in the fresh set, the primary point rejected 86.2% of
   41 no clips and caught 12 of 12; live `E4` had no judged-no wake on
   Office in 2.36 hours (plus the one unknown score-0 clip).
3. **Uncertain Office clips** on the old holdout: 76.9%, all six misses
   uncertain; dev Office 89.8% against stock's 96.3% (36 clips).
4. **Possible overlap** between the Role 1 training pool (its no-speech
   features contain FMA and FSD50K material) and Role 4A's FMA and ESC-50.
   Role 4B (MUSAN and LibriSpeech test-other) is unaffected.
5. `E5` had not run on a tablet at the time of the report; only `E4`
   (same binary layout) had.
6. **No multi-day household false-wake rate.** Role 4B is public audio; the
   6.99 live tablet-hours are weak preliminary evidence.
7. **Selection bias**: stock-selected sets favour stock on recall and other
   models on household rejection; the live set favours `E4` and `E5`; the
   old holdout is a third look; the fresh set is small (49 yes, 2 near
   misses, 3 uncertain).

The raw outputs (`round2/runs/final_eval.json` and its companions) are in
git-ignored folders on the dev VM and are not in the experiment
repository's history.
