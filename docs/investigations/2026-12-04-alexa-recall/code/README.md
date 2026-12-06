# Training code from the Alexa recall investigation

This folder holds the training, data-preparation, model-souping,
model-export and FlatBuffer-patching code from the
[Alexa recall investigation](../README.md), cleaned up for publication.

It is archival research code. It is not part of Wakewright, is not
maintained, is not run by CI and has no dependency manifest. It is not
runnable end to end as published: the evaluation harness it was run with
is not published (see [what is not published](#what-is-not-published-and-why)),
and you supply the models, data and harness pieces listed under
[what you must supply](#what-you-must-supply). Like the rest of the
repository it is licensed under [Apache-2.0](../../../../LICENSE).

The most reusable part is round 2's `stock_qat`: an in-place patcher for
the stock microWakeWord `alexa.tflite` and a quantisation-aware PyTorch
replica of it that reproduces LiteRT's int8 output bit for bit. Its
[README](round-2/stock_qat/README.md) lists the verified facts about the
stock model that it relies on.

## Contents

| Path                                                | What                                                                                                                                                                                                                                                                                                   |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [`round-2/stock_qat/`](round-2/stock_qat/README.md) | Reads every weight, scale and byte offset of the stock model, patches new weights and scales over the same bytes (`flatbuf.py`); a numpy integer reference (`int8_ref.py`); the fixed-scale QAT replica (`qat_model.py`); an exact tensor-66 extractor and the frontend helper (`extract_features.py`) |
| `round-2/eval/verify_model.py`                      | Checks that a candidate `.tflite` and manifest are deployable: input and output contracts, one XNNPACK partition with the same non-delegated ops as stock, operator versions no newer than stock's, manifest fields                                                                                    |
| [`round-2/head_exp/`](round-2/head_exp/README.md)   | Increment 2: augmenting the real clips, extracting exact tensor-66 features on the GPU, training only the dense head per fold, patching the heads in place                                                                                                                                             |
| [`round-2/e2e_ft/`](round-2/e2e_ft/README.md)       | Increment 3: data pools, end-to-end QAT fine-tuning of all layers with hard-negative re-mining, within-fold seed soups, the post-hoc dense temperature, patching and checking the fold models. The deployed model is the `E5_clean` recipe, three seeds souped, temperature 2                          |
| `round-2/tests/`                                    | pytest tests for `stock_qat`, `verify_model`, `head_exp` and `e2e_ft`, on synthetic audio, toy tables and the stock model                                                                                                                                                                              |
| `round-1/track-b/`                                  | Track B: an openWakeWord classifier head trained on frozen embeddings (embedding sets, training, ONNX export, final calibrated export)                                                                                                                                                                 |
| `round-1/track-c/`                                  | Track C: the microWakeWord retrain with the upstream trainer (synthetic clips, background decoding, training configs, a seeded trainer wrapper, a job queue); the feature builder is withheld (see below)                                                                                              |

Rounds and tracks are described in [Round 1: training tracks](../round-1-training.md),
[Round 2: method](../round-2-method.md) and
[Round 2: final evaluation](../round-2-final-evaluation.md).

## What is not published, and why

- **The replay and evaluation harness** (`src/wwlab` in the experiment
  repository, round 2's `eval/harness.py`, `eval/negatives.py`,
  `eval/stock_baseline.py`, `final_eval/` and the round 1 evaluation
  scripts). It replays clips the way Kiosk Satellite does, and its gate,
  pipeline, sensitivity and near-miss logic were ported from Kiosk
  Satellite's source, which is licensed CC BY-NC-ND 4.0 (no derivatives).
  Its openWakeWord classifier warm-up comes from an AGPL-3.0 card
  integration. Neither may be published here. The same applies to the
  pieces of that logic that sat inside otherwise original files, which
  were removed rather than rewritten: round 2's `count_mww`,
  `playback_cutoff`, `gate_score` and the `diagnose()` training
  diagnostic that used them; Track B's openWakeWord embedder (a subclass
  of the harness's ported pipeline) and its false-accept counting; and
  Track B's `--init stock` option, which read Kiosk Satellite's
  re-exported `alexa.onnx`.
- **Evaluation, reporting and glue scripts** that only wrap the harness:
  round 2's `head_exp/summary.py`, `e2e_ft/battery.py`, `fold_check.py`,
  `report.py` and `stock_qat/check_parity.py`; round 1's
  `track-b` `cv.py`, `compare.py` and `oof_export.py`; Track C's
  `evaluate.py`, `summarize.py`, `make_candidates.py` and `prep_real.py`.
  Their results are in the investigation pages.
- **Code adapted from a non-commercially licensed trainer.** Track C's
  feature builder (`features.py`) and its stock-model filter for synthetic
  negatives (`filter_synth_neg.py`) were adapted from wakesmith, which is
  licensed PolyForm Noncommercial 1.0.0 for versions after 0.2.0: the
  builder's worker set-up, sharding and feature writing and its
  augmentation settings, and the filter's scoring of a padded clip. So was
  the batch-prefetching patch in `run_train.py`, which was removed from
  that file. `build_features.sh`, which only ran these scripts, is withheld
  with them.
- **Data and results.** No audio, clip tables, features, models, caches,
  run outputs, negative-stream manifests, the unlock ledger or result
  files. The clips are household voice recordings.
- **Model manifests.** The deployed `alexa*.json` files are left out;
  their values are in [deployment](../deployment.md#manifests-and-cutoff-maths). They are
  modified copies of the stock manifest, and publishing them would need a
  modification notice and corrected attribution.
- **Dependency manifests and lockfiles** (`pyproject.toml`, `uv.lock`,
  `.python-version`). Dependency bots and dependency review would treat
  them as part of the product. Versions are in
  [Python and packages](#python-and-packages) instead.
- **Machine-specific scripts**: SSH wrappers, the model export from the
  owner's devices, and Track C's download script, whose downloads were not
  all pinned or checksummed. The downloads are described under
  [third-party data and models](#third-party-data-and-models).
- **The pre-registered plans** (`FINAL_PLAN.md`, `HOLDOUT_PLAN.md`). What
  they fixed is described in the round 2 and round 1 pages.

## What you must supply

- **The stock model.** `models/v2/alexa.tflite` and `alexa.json` from
  [`esphome/micro-wake-word-models`](https://github.com/esphome/micro-wake-word-models)
  at commit `40ff33f5` (Apache-2.0), SHA-256
  `9011a8155b04de858c48038529235cbc0e42e9fca05a55bf588cb80a653a723b`.
  Point `STOCK_TFLITE` at the `.tflite` and keep the `.json` beside it.
- **Your own clips and tables.** 16 kHz mono int16 WAV files named
  `<clip id>.wav`, and:
  - `dataset.parquet`, one row per clip: `id`, `fold` (0 to 3), `holdout`
    (bool), `label` (`yes`, `no` or empty) and, for Track B, `wake_word`;
  - for round 2, `dev_clips.csv` with the dev clips only (no holdout):
    `id`, `fold`, `label`, `subset` (`near_miss` marks near-miss clips)
    and `is_playback` (`True` or `False`).
- **Track C's feature sets, built yourself.** The microWakeWord trainer
  reads augmented spectrogram features, and `make_config.py` points it at
  these sets under `$TC_ROOT/data/features/`: `synth_pos` and `synth_neg`
  (from `gen_synth.sh`'s clips), and `real_<aug>/pos_f<k>`, `neg_f<k>` and
  `negfull_f<k>` for your own clips by fold. Build each in the format of
  the upstream Apache-2.0
  [microWakeWord training notebook](https://github.com/OHF-Voice/micro-wake-word/blob/main/notebooks/basic_training_notebook.ipynb):
  augment the 16 kHz clips with microWakeWord's own augmentation class
  over the AudioSet backgrounds and MIT impulse responses, compute the
  spectrograms with its feature generator, and write them as
  `training`/`validation`/`testing` RaggedMmap folders, stored as uint16
  (spectrogram value / 0.0390625, the encoding of the kahrendt sets). If
  you want sound-alike negatives that the stock model already accepts left
  out (as round 1 did), score them with the stock model and drop those
  that fire; `synth_neg` is that filtered set and `synth_negall` the
  unfiltered one, which some queue entries and round 2's data preparation
  also read. Round 2's data preparation reads the synthetic sets too.
- **The feature sets and audio listed under
  [third-party data and models](#third-party-data-and-models)**, in the
  folders the scripts' docstrings name.
- **A replay and scoring harness of your own.** Every model this code
  produces was chosen and judged by replaying clips and audio streams
  through it the way the device does: stream 16 kHz audio in 80 ms chunks
  through the microWakeWord frontend from a cold start, run the model on
  every three 10 ms feature frames, average its outputs over the
  manifest's `sliding_window_size`, compare with the device's effective
  cutoff and apply the device's warm-up, confirmation and cooldown rules,
  then count detections per clip and false accepts per hour of negative
  audio. Three stubs in the published code raise `NotImplementedError`
  where that harness was called; each message says what to return:
  - `round-2/e2e_ft/patch_models.py`: `replay_clip_probs`, the per-inference
    probabilities of a `.tflite` on one clip, for the parity check (or
    pass `--no-parity`);
  - `round-1/track-b/feats.py`: `Embedder`, an openWakeWord embedder
    returning one 96-value embedding per 1280-sample chunk and the 16
    embeddings that fill the classifier window before the first chunk;
  - `round-1/track-b/final.py`: `val_fa`, false accepts per hour on the
    openWakeWord validation stream at a cutoff, used to calibrate the
    exported model.

## Running it

Paths come from environment variables with defaults relative to the
working directory:

| Variable                          | Default                     | Used by           | Holds                                                                                                |
| --------------------------------- | --------------------------- | ----------------- | ---------------------------------------------------------------------------------------------------- |
| `STOCK_TFLITE`                    | `models/stock/alexa.tflite` | round 2           | the stock model (its `.json` beside it)                                                              |
| `R2_DATA`                         | `data`                      | round 2, CPU side | `dataset.parquet`, `clips/`                                                                          |
| `R2_WORK`                         | `work`                      | round 2, CPU side | tensor-66 caches and patched fold models                                                             |
| `R2_PC_ROOT`                      | `.`                         | round 2, GPU side | `clips/`, `dev_clips.csv`, `stock_spec.npz`, `work/`                                                 |
| `R2_PC_DATA`                      | `data`                      | round 2, GPU side | `negative_datasets/`, `features/` (the synthetic sets you built), `bg/audioset_16k/`, `dl/mit_rirs/` |
| `TB_DATA`, `TB_WORK`, `TB_MODELS` | `data`, `work`, `models`    | Track B           | inputs and features; training runs; exported models                                                  |
| `ORT115_PYTHON`                   | unset                       | Track B           | optional: a Python with onnxruntime 1.15.1, for the compatibility check                              |
| `TC_ROOT`                         | `.`                         | Track C           | `data/`, `runs/`, `logs/`                                                                            |
| `MWW_VENV`, `MWW_SRC`             | none                        | Track C           | the micro-wake-word virtualenv and checkout                                                          |
| `TTS_VENV`, `PIPER_SRC`           | none                        | Track C           | the piper-sample-generator virtualenv and checkout                                                   |

Round 2 runs as packages with `round-2` on `PYTHONPATH`, for example
`PYTHONPATH=round-2 python -m e2e_ft.train_e2e --exp E5_clean --seed 1`
from this folder. Track B's scripts import each other, so run them from
`round-1/track-b`. Track C's shell scripts find their Python helpers
beside themselves. Track C's order is: `gen_synth.sh`,
`prep_backgrounds.py`, your own feature build, then `make_config.py` and
`train.sh` per run (or `mkqueue.sh` and `jobqueue.py` for many). The order
of round 2's steps is in each package README and in each script's
docstring.

The tests need pytest and, for most of them, the stock model:

```sh
STOCK_TFLITE=/path/to/alexa.tflite python -m pytest round-2/tests
```

Without `STOCK_TFLITE` the tests that need it skip, and without torch the
torch tests skip. Before publication they were run on Python 3.12 with
the CPU versions below: 67 passed with torch and the stock model; 31
passed and 14 skipped without torch; 15 passed and 52 skipped without the
stock model. No test needs private data or the network.

## Python and packages

Python 3.12 on both machines. The versions are the ones the investigation
ran; nothing newer was tested.

| Package                                                                                             | Version                        | Machine | Used by                                      |
| --------------------------------------------------------------------------------------------------- | ------------------------------ | ------- | -------------------------------------------- |
| numpy                                                                                               | 2.5.5                          | both    | everything                                   |
| [ai-edge-litert](https://pypi.org/project/ai-edge-litert/) (LiteRT)                                 | 2.4.1                          | CPU     | `stock_qat`, `verify_model`, patching, tests |
| flatbuffers                                                                                         | 25.12.19                       | CPU     | `stock_qat.flatbuf.with_outputs`             |
| [pymicro-features](https://github.com/OHF-Voice/pymicro-features)                                   | 2.0.2                          | both    | the microWakeWord frontend                   |
| torch                                                                                               | 2.15.0 (CPU); 2.11 (CUDA 12.8) | both    | QAT replica, training, Track B               |
| scipy                                                                                               | 1.18.1                         | both    | augmentation                                 |
| soundfile                                                                                           | 0.14.0                         | both    | audio input                                  |
| pandas, pyarrow                                                                                     | 3.1.2, 26.0.1                  | both    | clip tables                                  |
| onnx, onnxruntime                                                                                   | 1.23.2, 1.32.0                 | CPU     | Track B export                               |
| requests                                                                                            | 2.34.2                         | CPU     | `dl_acav.py`                                 |
| pytest                                                                                              | 9.2.0                          | CPU     | tests                                        |
| [mmap_ninja](https://github.com/hristo-vrigazov/mmap.ninja)                                         | not recorded                   | GPU     | reading microWakeWord feature sets           |
| [micro-wake-word](https://github.com/OHF-Voice/micro-wake-word) (with its own requirements)         | commit `4665173`               | GPU     | Track C trainer                              |
| TensorFlow (`[and-cuda]`), Keras                                                                    | 2.21.0, 3.16                   | GPU     | Track C trainer                              |
| PyYAML                                                                                              | not recorded                   | GPU     | Track C configs                              |
| [piper-sample-generator](https://github.com/rhasspy/piper-sample-generator) (with its requirements) | commit `2971426`               | GPU     | synthetic clips                              |
| onnxruntime (separate environment)                                                                  | 1.15.1                         | CPU     | optional Track B compatibility check         |

## Third-party data and models

Only `round-1/track-b/dl_acav.py` downloads at run time. Everything else
was downloaded by hand into the folders the scripts read; the investigation
did not record checksums for these files, and two of them were taken from
a moving branch, so they are described here rather than scripted.

| Data or model                                                                                                                      | Version                                                                                                                                                         | Licence                                        | Used by                                 |
| ---------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- | --------------------------------------- |
| Stock microWakeWord `alexa` (`esphome/micro-wake-word-models`)                                                                     | commit `40ff33f5`, SHA-256 above                                                                                                                                | Apache-2.0                                     | round 2                                 |
| microWakeWord negative features `speech`, `dinner_party`, `no_speech`, `dinner_party_eval` (Hugging Face `kahrendt/microwakeword`) | revision `0da95f94302ca2f4aae3b18fc6560fa6d2bba3d1`                                                                                                             | **CC BY-NC 4.0 (non-commercial)**              | Track C and round 2 training negatives  |
| openWakeWord ACAV100M features and `validation_set_features.npy` (Hugging Face `davidscripka/openwakeword_features`)               | revision `985bf1b47e7f19c07741af82bfe32d5a9dc56096`; `dl_acav.py` fetches evenly spread byte ranges of the ACAV file, the validation file is downloaded by hand | **CC BY-NC-SA 4.0 (non-commercial)**           | Track B negatives and calibration       |
| openWakeWord melspectrogram and embedding models (what `Embedder` must wrap)                                                       | `dscripka/openWakeWord` commit `368c0371`                                                                                                                       | **CC BY-NC-SA 4.0 (non-commercial)**           | Track B features                        |
| AudioSet balanced-train audio (Hugging Face `agkphysics/AudioSet`, `data/bal_train/00–07.parquet`)                                 | `main` at the time; not pinned                                                                                                                                  | CC BY 4.0 (dataset card)                       | backgrounds for Track C and round 2     |
| MIT environmental impulse responses (Hugging Face `davidscripka/MIT_environmental_impulse_responses`, `16khz/`)                    | `main` at the time; not pinned                                                                                                                                  | not stated by the source                       | reverberation for all tracks            |
| piper-sample-generator models `en-us-libritts-high.pt`, `en_US-libritts_r-medium.pt`                                               | releases v1.0.0 and v2.0.0                                                                                                                                      | MIT (code); trained on LibriTTS(-R), CC BY 4.0 | synthetic "Alexa" and sound-alike clips |

Some of these are licensed for non-commercial use only. Features, models
or weights trained on them (any round 2 fine-tune, Track B and Track C
models) carry those terms, and so cannot be added to Wakewright, which
accepts no non-commercially licensed model or dataset. This code was used
for one household's own devices.

## Changes from the original

Clean-up removed private detail and dead code, fixed paths and otherwise
kept behaviour unchanged:

- **Paths.** Home-directory, machine and repository-relative paths became
  the environment variables above. Track C's scripts call their helpers
  from their own folder instead of a fixed path. The GPU machine's
  `sys.path` workaround for `mmap_ninja` was dropped: install it in the
  environment that runs the code.
- **Removed Kiosk Satellite-derived code** (see above): `count_mww` and
  `playback_cutoff` from `e2e_ft/common.py`; `gate_score` from
  `head_exp/common.py`; `diagnose()` and its call from
  `e2e_ft/train_e2e.py`, whose `eval.pkl` therefore no longer has a
  `diag` entry; the effective-cutoff warning (and its
  `effective_cutoff_very_plus3` detail) from `verify_model.py`; the
  embedder from Track B's `feats.py`; `stock_state()`, `--init stock` and
  `--l2sp` (which applied only to stock initialisation) from Track B's
  `train.py`.
- **Stubs** where original code called the harness: `replay_clip_probs`,
  `Embedder` and `val_fa`, as listed above.
- **Moved, not changed.** The pymicro-features streaming helper
  (`features`) moved into `stock_qat/extract_features.py`, with the clip
  offsets and chunk size it used. Track B's label-free calibration
  (`calibrate`, a bisection on the shift) moved from the unpublished
  `cv.py` into `final.py`. The test helpers `litert_run_q`, `perturb` and
  `lut_sweep` moved from the unpublished `check_parity.py` into
  `test_stock_parity.py`. Track B's dataset loading reads
  `dataset.parquet` directly instead of through the harness.
- **Downloads.** Track C's `download.sh` was removed, and `gen_synth.sh`
  no longer downloads the piper models; it stops if they are missing.
  `prep_backgrounds.py` no longer skips files lacking the download
  script's `.done` markers: it decodes every AudioSet shard and unzips
  every `kahrendt_<set>.zip` present, and its docstring names the files it
  expects. Its unused `zipfile` import was dropped.
- **Withheld after the provenance check** (see above): `features.py`,
  `filter_synth_neg.py` and `build_features.sh` were removed, and
  `run_train.py` lost its batch-prefetching patch of
  `microwakeword.data.FeatureHandler.get_data`. The upstream trainer then
  builds each training batch itself between steps, as it does on its own,
  so training still works, only slower (the patch existed because the GPU
  sat idle while batches were built). With the forked workers gone, the
  seed now also covers batch sampling. `run_train.py` keeps its seeding and
  the `MWW_GPU_MEM_MB` memory cap.
- **Shell quoting.** Path and argument expansions in `mww-env.sh`,
  `gen_synth.sh` and `train.sh` are quoted.
- **Tests.** Tests that read private clips, trained runs or the harness
  were removed (`test_dev_table_has_only_dev_clips`,
  `test_saved_experiments_are_fold_isolated`,
  `test_gate_score_matches_tablet_gate`, `test_saved_patched_models_verify`,
  `test_saved_runs_are_fold_isolated`, `test_soup_parity_on_dev_clips`,
  `test_e5_soup_cold_start_is_quiet`). The parity tests use deterministic
  synthetic audio instead of ten dev clips. The tensor-66 extractor test
  compares the extractor's output with a plain LiteRT run of the stock
  model instead of with the harness's replay. Tests that need the stock
  model or torch skip cleanly without them.
- **Small dead code**: an unused import in Track B's `export.py`.
- **Comments, docstrings and READMEs**: references to the private
  machines, environments, harness and reports were rewritten; the package
  READMEs now describe only the published modules.
- Track B's exported ONNX files still name the experiment repository in
  their `producer_name` metadata (`wakeword-lab trackB`), as before.
