# head_exp: Inc 2, fine-tuning the stock Dense(320 → 1) head on the exact frozen backbone

The stock backbone is frozen, so tensor 66 (`[T, 320]` int8) is exactly
stock's. Only the dense head is trained, with fixed-scale QAT
(`stock_qat.StockMixedNetQAT.forward_head`), and then patched in place
into the stock `alexa.tflite`. Each patched fold model passes three
checks:

- it has the same 45 ops and a single XNNPACK partition as stock;
- `verify_model` passes;
- when LiteRT replays every fold-k dev clip through the patched file, the
  uint8 output equals the PyTorch head's output on every inference
  (0/255).

## Pipeline

| Step                                                                                                                                                                                                                          | Where                 | Module                           |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- | -------------------------------- |
| Copy the dev "Alexa" clips (yes/no labels, `holdout == False` asserted), `dev_clips.csv` and `stock_spec.npz` to the GPU machine (`$R2_PC_ROOT`)                                                                              | CPU → GPU machine     | by hand                          |
| Make 8 augmented copies per clip: phase, gain/clipping, AudioSet noise, 3.4 kHz low-pass, 20–150 ms zero gaps, AudioSet priming lead-in                                                                                       | GPU machine, no torch | `pc_aug_real.py`                 |
| Extract exact tensor 66 + stock logits on the GPU. Kahrendt `speech`/`dinner_party`/`no_speech` and `synth_neg(all)` are scored in full and hard-mined; `synth_pos` keeps the tails; `dinner_party_eval` keeps whole sessions | GPU machine, torch    | `extract_pc_feat66.py`           |
| Train the 4-fold out-of-fold heads: gate-aware MIL, asymmetric KD, L2-SP, cosine + EMA, fixed schedule                                                                                                                        | GPU machine, torch    | `train_head.py`                  |
| Patch, check parity, write `alexa.json` and `fold_meta.json`                                                                                                                                                                  | CPU machine, LiteRT   | `patch_heads.py`                 |
| Score each fold model on its own fold, and on the held-out streams                                                                                                                                                            | CPU machine           | your own harness (not published) |

```sh
# GPU machine, from the code/ folder; R2_PC_ROOT holds clips/, dev_clips.csv,
# stock_spec.npz and work/; R2_PC_DATA holds the feature sets and backgrounds
export PYTHONPATH=round-2
python -m head_exp.pc_aug_real --copies 8
python -m head_exp.extract_pc_feat66
python -m head_exp.train_head --exp stock
python -m head_exp.train_head --exp H3_linear_w5_gate
# CPU machine, after copying $R2_PC_ROOT/work/head_exp/<exp> to $R2_WORK/head_exp/<exp>
python -m head_exp.patch_heads H3_linear_w5_gate
```

Fold models live in `$R2_WORK/head_exp/<exp>/f{0..3}/` as `alexa.tflite`,
`alexa.json` and `fold_meta.json`. The fold-k model must score only fold
k. Each manifest carries stock's micro block unchanged; calibrating it is
the evaluation harness's job.

## Rules enforced in code

- Fold isolation. A fold-k model trains only on clips with `fold != k`;
  this covers both engines and all augmented copies.
  `common.real_rows_for_fold` and `assert_fold_isolated` enforce it during
  training, and the tests re-check the helpers.
- No selection on the scored fold. The schedule is fixed and the final EMA
  weights are exported.
- Held-out evaluation data. `dinner_party_eval` is never trained on. 10%
  of the entries of each mined source (`entry % 10 == 0`) are also held
  out, as a hard-negative check.
- `synth_negall` is off by default. It keeps sound-alikes that stock
  accepts, including "Alexa's not here", and Round 1 showed that training
  on them costs recall. The filtered `synth_neg` is used instead.

## Facts measured on the way

- Spectrogram encoding. `uint16 × 0.0390625` quantises to the same int8
  input as the float frontend output: 0 diffs.
- Frontend difference between machines. One machine's pymicro-features
  2.0.2 differed from the other's in 3 of 11,920 float values on one clip
  (2 int8 values). This is CPU float rounding; training features computed
  on the GPU machine carry it.
- Backbone parity. The GPU backbone equals LiteRT's tensor-66 cache: 0
  diffs over 3,910 inferences. The stock head reproduces every cached u8
  on all 613 dev clips.
