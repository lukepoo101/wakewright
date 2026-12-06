# stock_qat: exact patching and fixed-scale QAT of the stock Alexa model

Fine-tune the stock microWakeWord `alexa.tflite` without re-exporting it.
The PyTorch replica reproduces LiteRT/XNNPACK int8 execution bit for bit,
and trained weights are written back over the stock FlatBuffer's own
bytes. Patching stock's own weights gives a byte-identical file. Patched
models keep the same 45 ops, op versions and single XNNPACK partition.

The stock model is `models/v2/alexa.tflite` from
[`esphome/micro-wake-word-models`](https://github.com/esphome/micro-wake-word-models)
(Apache-2.0) at commit `40ff33f5`, SHA-256
`9011a8155b04de858c48038529235cbc0e42e9fca05a55bf588cb80a653a723b`. Set
`STOCK_TFLITE` to its path (default `models/stock/alexa.tflite`, relative
to the working directory) and keep its `alexa.json` beside it.

| Module                | Needs                                                                       | Purpose                                                                                           |
| --------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `flatbuf.py`          | numpy (+ `ai_edge_litert` to parse/patch, `flatbuffers` for `with_outputs`) | `extract_stock_spec`, `patch_tflite`, `StockSpec.save/load`, `with_outputs` (tap models)          |
| `int8_ref.py`         | numpy                                                                       | integer forward pass matching XNNPACK at every tensor                                             |
| `qat_model.py`        | torch, numpy                                                                | `StockMixedNetQAT`: `forward`, `forward_head`, `export_state_dict`                                |
| `extract_features.py` | `ai_edge_litert`, `pymicro_features`                                        | exact int8 tensor 66 `[N, 320]` per clip, plus the model output; the frontend helper (`features`) |

Run everything with `round-2` on `PYTHONPATH`, for example
`PYTHONPATH=round-2 python -m stock_qat.flatbuf` from the `code/` folder.
The tests are in `../tests/test_stock_parity.py`.

## Environments

The investigation used two machines:

- A CPU machine with torch 2.15 (CPU), LiteRT 2.4.1 and `pymicro_features`
  for patching, parity checks and the tests.
- A GPU machine with torch 2.11 (CUDA 12.8) and no LiteRT. Save the spec
  on a machine with LiteRT
  (`python -m stock_qat.flatbuf --save stock_spec.npz`), then build
  `StockMixedNetQAT("stock_spec.npz")` on the GPU machine. Patch and
  evaluate where LiteRT is installed.

## Stock model facts (verified)

- Subgraph 0 has 45 operators. LiteRT lists 46 entries because the 46th
  is its `DELEGATE` node. One XNNPACK partition (inputs t0–t31, output
  t68) covers everything except `QUANTIZE`.
- The six stream states are initialised by subgraph 1 (`CALL_ONCE`) to
  int8 −128, their zero point, which is 0.0. Streaming is therefore
  exactly left zero-padding.
- Every bias scale is bitwise `float32(in_scale * w_scale)`. Every weight
  channel uses the full ±127, so recomputing max|w|/127 reproduces stock's
  scales exactly. The conv/depthwise weights are quantised per channel;
  the dense weight uses one scale for the whole tensor.
- Requantisation (XNNPACK fp32):
  `q = clamp(rint(float32(acc) * (float32(s_in*s_w) / s_out)) + zp)`. The
  LOGISTIC table was checked for all 256 logits.
- LiteRT recomputes multipliers from the file's scales when it loads the
  model. Patched scales therefore take effect directly; models patched
  with new scales match `int8_ref` bit for bit.
- The conv1 (t30) and dw1 (t28) biases are zero and share buffer 29, so
  in-place patching keeps them zero (`patch_bytes` raises otherwise).
  Re-serialising the model with separate non-zero buffers works (one
  partition, exact), but the file is then no longer an in-place patch.
- TFLite's reference kernels (no XNNPACK) are **not** bit-identical to
  XNNPACK: 2.9% of inferences differ, by up to 15/255. Everything here
  matches XNNPACK, which is LiteRT's default on CPU.

## QAT notes

The forward value is computed through an integer path in float64, so it
is exact on CPU and on GPU, even with TF32 enabled. Gradients use the STE
through the float32 path. Weight scales are either `fixed` (stock's; the
STE clips at ±127 × scale) or `dynamic` (max|w|/127 each step; no clip, so
each channel's largest weight keeps its full gradient). conv1/dw1 biases
stay zero. Sequences shorter than 3 frames give empty outputs.

`patch_tflite` rejects non-finite weights, biases or scales, scales ≤ 0,
and int32 biases beyond 2\*\*30 (a near-dead channel). It writes the
output file only after verification passes. Patch with
`patch_tflite(stock, out, model.export_state_dict(), update_weight_scales=True)`.
