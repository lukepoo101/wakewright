# e2e_ft: Inc 3, end-to-end fixed-scale QAT fine-tuning of the stock model

All 24,481 parameters of the stock `alexa.tflite` are fine-tuned: 10
weight tensors and the 8 non-shared biases. The conv1 and dw1 biases share
one zero buffer, so they stay at 0. The model is
`stock_qat.StockMixedNetQAT(spec, weight_scale_mode="dynamic")`:
activation scales stay fixed at stock's values, and per-channel weight
scales are recomputed every step. The trained weights, biases and scales
are then written in place over stock's own bytes. The result is the same
55,856-byte file with the same 45 ops, op versions and single XNNPACK
partition.

## Pipeline

| Step                                                                                                                                                                                                                                                                 | Where                 | Module                                              |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- | --------------------------------------------------- |
| Whole 3 s dev clips: clean (3 eval offsets, streamed in 80 ms chunks) + 24 tablet-domain augmented copies each (phase, start trim, RIR, AudioSet at −2..+20 dB, 3.4 kHz low-pass, gain/soft/hard clipping, zero gaps, warm-frontend priming lead-in kept or dropped) | GPU machine, no torch | `prep_data.py real`                                 |
| 80k synthetic positives (whole 308 frames); Role-1 180-frame negative windows from speech, dinner_party, no_speech and synth_neg (random + stock-mined, with stock's logits); held-out check windows; dinner_party_eval                                              | GPU machine, torch    | `prep_data.py pools`                                |
| Office low-pass table: per-channel map from full-band int8 features to their 3.4 kHz low-passed values, from Role-1 AudioSet only                                                                                                                                    | GPU machine, no torch | `prep_data.py lp_table`                             |
| Train each fold: Stage 1, then mine new hard negatives with the Stage-1 EMA model (`mine_hard_negatives`), then Stage 2; export the final EMA weights                                                                                                                | GPU machine, torch    | `train_e2e.py`                                      |
| Within-fold seed soup (mean of float state dicts, same fold only)                                                                                                                                                                                                    | either                | `soup.py`                                           |
| Post-hoc dense temperature (`dense.weight`, `dense.bias` / τ; no retraining)                                                                                                                                                                                         | either                | `soup.py --temper soup --tau 2`                     |
| Patch, check 0/255 parity against a LiteRT replay of every fold-k clip, `verify_model`, fold isolation; write `alexa.json` and `fold_meta.json`                                                                                                                      | CPU machine, LiteRT   | `patch_models.py` (the replay is a stub; see below) |
| Four-fold out-of-fold evaluation on held-out streams, cold-start checks, comparison tables                                                                                                                                                                           | CPU machine           | your own harness (not published)                    |

```sh
# GPU machine, from the code/ folder (paths: see common.py)
export PYTHONPATH=round-2
python -m e2e_ft.prep_data real --copies 24
python -m e2e_ft.prep_data pools
python -m e2e_ft.prep_data lp_table
python -m e2e_ft.train_e2e --exp E5_clean --seed 1 --folds 0 1 2 3 -1   # -1: all dev folds; seeds 2, 3 likewise
python -m e2e_ft.soup "$R2_PC_ROOT/work/e2e_ft/runs/E5_clean" --seeds 1 2 3 --folds 0 1 2 3 all
python -m e2e_ft.soup "$R2_PC_ROOT/work/e2e_ft/runs/E5_clean" --temper soup --tau 2 --folds 0 1 2 3 all
# CPU machine, after copying the run folders to $R2_WORK/e2e_ft/runs/
python -m e2e_ft.patch_models "$R2_WORK/e2e_ft/runs/E5_clean/soup_tau2" --folds 0 1 2 3 all
```

`patch_models.py` checks parity against the investigation's replay
harness, which is not published. `replay_clip_probs` raises
`NotImplementedError`; fill it in with a LiteRT replay that streams the
clip in 80 ms chunks from a cold start and returns the per-inference
probabilities (`stock_qat.extract_features.Tensor66Extractor.run_clip`
returns the uint8 outputs), or pass `--no-parity`.

## Rules enforced in code

- Fold isolation. A fold-k model trains only on dev clips with
  `fold != k`, including every augmented copy
  (`head_exp.common.real_rows_for_fold`). `patch_models` re-checks the
  saved training ids against `dataset.parquet`: none may be in fold k, and
  none may be holdout clips.
- No selection on the scored fold. The step schedule is fixed (warm-up,
  cosine decay, EMA), and the final EMA weights are exported.
- Negatives come only from Role 1 (`common.ROLE1_SOURCES`), and only from
  entries with `entry % 10 != 0`. `dinner_party_eval` is a diagnostic and
  is never trained on. The evaluation roles, holdout clips and
  `synth_negall` are never read.
- Soups average seeds of one fold only. `soup.build_fold_soup` rejects
  members from other folds and members trained on different clips.

## Cold start and the E5 recipe

In E1–E4, positives earned credit over every output (t = 0…T). Role-1
negatives, meanwhile, were scored only on the last 12 full-context
outputs. The models therefore learned a cold-start transient: E4 reaches a
median of 0.55 over the first 33 outputs of cold Role-3 speech, where
stock reaches 0.00.

The tablet gate never fires inside its 33-inference warm-up, but cold clip
replays did fire there. E3 (no real negatives) consisted of almost nothing
but that transient. E5_clean uses the following settings (the E1–E4
defaults are kept for the record):

- `pos_min_t=33`: no positive credit before the gate's warm-up.
- `neg_all_frames=True`: the Role-1 gate BCE and distillation cover all 60
  outputs of each window.
- `lp_p=0.25`: a quarter of the Role-1 windows go through the 3.4 kHz
  low-pass table.
- `pos_target=0.97`.

## Loss

A sliding mean of `sigmoid(logit)` over `w` inferences is the score the
tablet thresholds; positives need two consecutive means above it. Each
loss term is a weighted batch mean:

- Positives use gate MIL: BCE(max_t min(m_t, m_t+1), 0.98). This covers
  real clips (near-miss and playback yes clips weigh 2×) and synthetic
  positives.
- Negatives use −log(1 − max_t m_t). This covers real judged-no clips
  (weight `w_real_neg`) and the last 12 full-context outputs of each
  Role-1 window. The receptive field is 49 inferences.
- Asymmetric distillation, `relu(logit − logit_stock)²` on those outputs:
  strong on speech, mild on dinner_party and no_speech.
- L2-SP to stock in units of each tensor's standard deviation, plus
  SpecAugment on 30% of the positives.
- Optimiser: AdamW with no weight decay. conv1 trains at 0.3× the learning
  rate; gradients are clipped to norm 1.0.

Results and recipe decisions are in
[Round 2: method](../../../round-2-method.md) and
[Round 2: final evaluation](../../../round-2-final-evaluation.md).
