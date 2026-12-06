# Where things are

The training, data-preparation, souping, export and model-patching code
from this investigation is published, cleaned up, in
[`code/`](code/README.md) as archival research code. Its README lists
what was published, what was left out and why, and what a reader must
supply to run it.

Everything else stays private:

- The clips are household voice recordings, so they stay on the owner's
  machines: they were copied only to the dev VM and the GPU PC, never to a
  cloud service or external API. Models, features, caches and results
  stay with them.
- The replay and evaluation harness is not published. It ports gate,
  pipeline and cutoff logic from Kiosk Satellite's source, whose licence
  (CC BY-NC-ND 4.0) forbids derivatives, and the code that only wraps it
  is left out with it.

## The experiment repository

`wakeword-lab`, a private Git repository on the dev VM, separate from
Wakewright. It holds code, reports and small configuration files; audio,
datasets, caches, model files and raw results are git-ignored and live
next to it on the dev VM.

| Path                                | What                                                                                                                                         |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `README.md`                         | how to rebuild the dataset and harness from scratch, and evaluate a model                                                                    |
| `research/training-routes.md`       | the research survey of trainers, tools and routes                                                                                            |
| `REPORT-phase1.md`                  | round 1 baselines and harness, corrected after review (commit `2bc7d77`)                                                                     |
| `REPORT-trackB.md`                  | round 1 Track B, openWakeWord classifier (commits `fe3841e`, `7816bae`, `3a54912`)                                                           |
| `REPORT-trackC.md`                  | round 1 Track C, microWakeWord retrain (final commit `1f7d5b7`; the first version, `927b8de`, is superseded)                                 |
| `REPORT-round2.md`                  | round 2, reviewed (commit `b93dc94`)                                                                                                         |
| `src/wwlab/`                        | the harness: export, dataset, replay of all three engines, caches, evaluation, negatives, `wwlab-eval`                                       |
| `trackB/`                           | Track B code                                                                                                                                 |
| `trackC/`                           | Track C code, including the GPU PC scripts and `HOLDOUT_PLAN.md`                                                                             |
| `round2/`                           | round 2 code: `eval/`, `stock_qat/`, `head_exp/`, `e2e_ft/`, `final_eval/`, `FINAL_PLAN.md`, `negative_manifest.json`, `unlock_ledger.jsonl` |
| `round2/deploy/E5_clean_soup_tau2/` | the deployed package: four manifests and a README; the model file is git-ignored                                                             |
| `deploy/manifest-candidate/`        | round 1's recommended manifest (0.714 / 5) with install notes; never deployed                                                                |
| `deploy/round2-office-test/`        | the `E4_pos2` files deployed first, with the deployment log and rollback notes                                                               |

Of the code above, the training, data-preparation, souping and patching
modules of `round2/stock_qat/`, `round2/head_exp/` and `round2/e2e_ft/`,
`round2/eval/verify_model.py`, most of the training scripts in `trackB/`
and `trackC/` (the GPU PC scripts), and the tests that run without private
data are published in [`code/`](code/README.md). Those folders' evaluation
and reporting scripts, which wrap the harness, are withheld, as is the
Track C code adapted from a non-commercially licensed trainer;
[`code/README.md`](code/README.md#what-is-not-published-and-why) lists
every withheld file and why. The rest of the table is private.

Git-ignored, on the dev VM only:

- `data/`: the exported clips, their metadata and judge results, and the
  dataset table with labels, groups, folds and the holdout flag.
- `models/`: the stock models copied from Kiosk Satellite's source, Track
  B's classifiers, Track C's 39 models and 22 candidate folders.
- `negatives/`, `round2/data/`: the public negative audio and the four
  round 2 roles.
- `runs/`, `round2/runs/`, `round2/work/`: caches, tables and raw results,
  including `round2/runs/final_eval.json` and the round 2 training runs.

## The GPU PC

A WSL2 Ubuntu 24.04 distribution created for this work, about 75 GB:
downloads, features, synthetic audio, Python environments, a copy of the
dev clips, and Track C's training checkpoints (which exist only there).
Every exported model, log and configuration is also on the dev VM. The
owner chose to keep the distribution after round 2.

## Model checksums

| Model                                             | SHA-256                                                            |
| ------------------------------------------------- | ------------------------------------------------------------------ |
| Stock microWakeWord `alexa.tflite` (v2)           | `9011a8155b04de858c48038529235cbc0e42e9fca05a55bf588cb80a653a723b` |
| Round 2 `E4_pos2` soup (deployed 17:13-20:53 UTC) | `60aa649d03375be50027eb31d0a5b556bc122b799bb439afdac9026605fb0c58` |
| Round 2 `E5_clean_soup_tau2` (deployed now)       | `d0b31c3ada927e7caf25949746e8bf3c9c75c437f48354614c9d7a2baf0eadaf` |

## Public sources used

| Source                                                           | Version             | Used for                                                                                                                                                |
| ---------------------------------------------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Kiosk Satellite (`jxlarrea/kiosk-satellite`)                     | commit `cb91cc4`    | engine behaviour, cutoff maths, custom models; the private replay harness ports its logic, so the harness is not published and none of it is in `code/` |
| `OHF-Voice/micro-wake-word`                                      | commit `4665173`    | Track C trainer                                                                                                                                         |
| `esphome/micro-wake-word-models`                                 | commit `40ff33f5`   | the published v2 `alexa` model                                                                                                                          |
| `dscripka/openWakeWord`                                          | commit `368c0371`   | Track B features and validation stream                                                                                                                  |
| `rhasspy/piper-sample-generator`                                 | commit `2971426`    | synthetic "Alexa" and sound-alike clips                                                                                                                 |
| `kahrendt/microwakeword` negative features                       | revision `0da95f94` | Track C and round 2 training negatives                                                                                                                  |
| LibriSpeech, FMA, ESC-50, MUSAN, AudioSet, MIT impulse responses | -                   | negative audio and augmentation                                                                                                                         |
