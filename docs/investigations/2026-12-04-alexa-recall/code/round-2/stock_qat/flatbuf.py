"""Inspect and patch the stock microWakeWord alexa.tflite in place.

The stock model is `models/v2/alexa.tflite` from esphome/micro-wake-word-models (Apache-2.0)
at commit 40ff33f5, SHA-256 9011a8155b04de858c48038529235cbc0e42e9fca05a55bf588cb80a653a723b.
Its path comes from the STOCK_TFLITE environment variable (default
models/stock/alexa.tflite, relative to the working directory).

The stock model is a streaming microWakeWord "mixednet": conv1 (k5, stride 3, 40->32,
ReLU), then four depthwise (k5/9/13/21, no activation) + pointwise (->64, BN folded,
ReLU) blocks, a 5-frame stream buffer flattened to 320 values and Dense(320->1) ->
LOGISTIC -> QUANTIZE(uint8). Activations are int8 with fixed (scale, zero_point);
conv/depthwise weights are per-channel symmetric int8, the dense weight is per-tensor.
Streaming state lives in six resource variables initialised by subgraph 1 (CALL_ONCE)
to int8 -128 (= 0.0, since every state tensor has zero_point -128).

`extract_stock_spec` reads every weight, bias, scale and the byte offsets of their data.
`patch_tflite` writes new int8 weights, int32 biases and (optionally) float32 weight and
bias scales over those bytes. The file length, graph, op versions and XNNPACK
partitioning are unchanged, so a round trip of the stock weights is byte-identical.

Torch-layout state dict used by `StockSpec.state_dict`, `patch_tflite` and
`qat_model.StockMixedNetQAT`:
  conv1.weight [32, 40, 5]     dwN.weight [C, 1, K]     pwN.weight [64, Cin, 1]
  dense.weight [1, 320]        <layer>.bias [Cout]      <layer>.weight_scale [Cout]
The 320 dense inputs are frame-major: index = frame * 64 + channel, frame 0 oldest.

Needs `ai_edge_litert` (for its generated schema) to extract or patch. A saved spec
(`StockSpec.save` / `StockSpec.load`) needs only numpy, for environments without LiteRT.
"""

from __future__ import annotations

import hashlib
import json
import os
from dataclasses import asdict, dataclass, field
from pathlib import Path

import numpy as np

STOCK_TFLITE = Path(os.environ.get("STOCK_TFLITE", "models/stock/alexa.tflite"))

# name: (builtin op, weight tensor, bias tensor, input activation, output activation)
EXPECTED_LAYERS = {
    "conv1": ("CONV_2D", 31, 30, 42, 44),
    "dw1": ("DEPTHWISE_CONV_2D", 29, 28, 46, 48),
    "pw1": ("CONV_2D", 27, 26, 48, 49),
    "dw2": ("DEPTHWISE_CONV_2D", 25, 24, 51, 53),
    "pw2": ("CONV_2D", 23, 22, 53, 54),
    "dw3": ("DEPTHWISE_CONV_2D", 21, 20, 56, 58),
    "pw3": ("CONV_2D", 19, 18, 58, 59),
    "dw4": ("DEPTHWISE_CONV_2D", 17, 16, 60, 62),
    "pw4": ("CONV_2D", 15, 14, 62, 63),
    "dense": ("FULLY_CONNECTED", 13, 12, 66, 67),
}
LAYER_NAMES = list(EXPECTED_LAYERS)
# Activation tensors that carry a fake-quantised value in the QAT replica.
ACT_TENSORS = (44, 48, 49, 53, 54, 58, 59, 62, 63, 66, 67)
STREAMS = {  # variable: (kernel frames kept, activation tensor feeding it)
    "stream_6/states": (2, 38),
    "stream_7/states": (4, 44),
    "stream_8/states": (8, 49),
    "stream_9/states": (12, 54),
    "stream_10/states": (20, 59),
    "stream_11/states": (4, 63),
}
INPUT_TENSOR, LOGIT_TENSOR, SIGMOID_TENSOR, OUTPUT_TENSOR = 0, 67, 68, 69
FEAT_TENSOR = 66
# Subgraph 0 operators. LiteRT's op list shows 46 entries: these 45 plus the DELEGATE node.
N_OPS = 45

# QuantizationParameters / Buffer vtable slots (TFLite schema v3).
_QP_SCALE, _QP_ZERO_POINT, _BUF_DATA = 8, 10, 4


def _schema():
    from ai_edge_litert import schema_py_generated as s

    return s


def _opname(s, code) -> str:
    names = {v: k for k, v in vars(s.BuiltinOperator).items() if not k.startswith("_")}
    return names[max(code.BuiltinCode(), code.DeprecatedBuiltinCode())]


def _vector(table, slot: int) -> tuple[int, int]:
    """(absolute byte position, element count) of a vector field of a FlatBuffer table."""
    o = table._tab.Offset(slot)
    if o == 0:
        return 0, 0
    return table._tab.Vector(o), table._tab.VectorLen(o)


@dataclass
class LayerSpec:
    name: str
    kind: str  # conv | dw | pw | fc
    op_index: int
    w_tensor: int
    b_tensor: int
    in_tensor: int
    out_tensor: int
    relu: bool
    kernel: int
    stride: int
    tfl_shape: list  # TFLite weight shape
    quantized_dim: int
    w_q: np.ndarray  # int8, TFLite layout
    w_scale: np.ndarray  # float32 [Cout]
    b_q: np.ndarray  # int32 [Cout]
    b_scale: np.ndarray  # float32 [Cout]
    in_scale: float
    in_zp: int
    out_scale: float
    out_zp: int
    b_buffer: int
    w_off: int  # byte offsets into the .tflite file
    b_off: int
    w_scale_off: int
    b_scale_off: int
    b_buffer_shared_with: list = field(default_factory=list)

    # ---- layout helpers (TFLite <-> torch) ----
    def to_torch(self, w_tfl: np.ndarray) -> np.ndarray:
        w = np.asarray(w_tfl).reshape(self.tfl_shape)
        if self.kind == "conv":  # [O, K, 1, I] -> [O, I, K]
            return np.ascontiguousarray(w[:, :, 0, :].transpose(0, 2, 1))
        if self.kind == "dw":  # [1, K, 1, C] -> [C, 1, K]
            return np.ascontiguousarray(w[0, :, 0, :].T[:, None, :])
        if self.kind == "pw":  # [O, 1, 1, I] -> [O, I, 1]
            return np.ascontiguousarray(w[:, 0, 0, :][:, :, None])
        return np.ascontiguousarray(w)  # fc [1, 320]

    def to_tflite(self, w_torch: np.ndarray) -> np.ndarray:
        w = np.asarray(w_torch)
        if self.kind == "conv":
            return np.ascontiguousarray(w.transpose(0, 2, 1)[:, :, None, :])
        if self.kind == "dw":
            return np.ascontiguousarray(w[:, 0, :].T[None, :, None, :])
        if self.kind == "pw":
            return np.ascontiguousarray(w[:, :, 0][:, None, None, :])
        return np.ascontiguousarray(w.reshape(self.tfl_shape))

    @property
    def w_q_torch(self) -> np.ndarray:
        return self.to_torch(self.w_q)

    @property
    def cout(self) -> int:
        return len(self.b_q)

    def scale_bcast(self, scale: np.ndarray) -> np.ndarray:
        """Reshape a per-channel scale to broadcast over the torch-layout weight."""
        s = np.asarray(scale, dtype=np.float32)
        nd = 2 if self.kind == "fc" else 3
        return s.reshape((-1,) + (1,) * (nd - 1)) if len(s) > 1 else s.reshape((1,) * nd)

    @property
    def weight(self) -> np.ndarray:
        """Dequantised float32 weight, torch layout."""
        return (self.w_q_torch.astype(np.float32) * self.scale_bcast(self.w_scale)).astype(np.float32)

    @property
    def bias(self) -> np.ndarray:
        return (self.b_q.astype(np.float32) * self.b_scale).astype(np.float32)


@dataclass
class StockSpec:
    path: str
    sha256: str
    nbytes: int
    input_scale: float
    input_zp: int
    layers: dict  # name -> LayerSpec
    logit_scale: float  # tensor 67
    logit_zp: int
    sigmoid_scale: float  # tensor 68
    sigmoid_zp: int
    output_scale: float  # tensor 69 (uint8)
    output_zp: int
    state_init: dict  # variable name -> int8 array (from subgraph 1)
    state_scale: dict  # variable name -> (scale, zp) of the initial value tensor
    ops: list  # subgraph 0 op names
    op_versions: dict  # op name -> version

    def state_dict(self) -> dict:
        """Dequantised stock weights in torch layout (+ exact weight scales)."""
        sd = {}
        for n, L in self.layers.items():
            sd[f"{n}.weight"] = L.weight
            sd[f"{n}.bias"] = L.bias
            sd[f"{n}.weight_scale"] = L.w_scale.copy()
        return sd

    def sigmoid_lut(self) -> np.ndarray:
        """int8 LOGISTIC output for each int8 logit -128..127 (XNNPACK qs8 sigmoid table)."""
        return xnnpack_sigmoid_lut(self.logit_scale, self.logit_zp, self.sigmoid_scale, self.sigmoid_zp)

    # ---- (de)serialisation that needs only numpy ----
    def save(self, path: str | Path) -> None:
        arrays, meta = {}, {k: v for k, v in asdict(self).items() if k not in ("layers", "state_init")}
        meta["layers"] = {}
        for n, L in self.layers.items():
            d = {}
            for k, v in asdict(L).items():
                if isinstance(v, np.ndarray):
                    arrays[f"{n}/{k}"] = v
                else:
                    d[k] = v
            meta["layers"][n] = d
        for k, v in self.state_init.items():
            arrays[f"state/{k}"] = v
        arrays["__meta__"] = np.frombuffer(json.dumps(meta).encode(), dtype=np.uint8)
        np.savez(path, **arrays)

    @classmethod
    def load(cls, path: str | Path) -> StockSpec:
        z = np.load(path)
        meta = json.loads(bytes(z["__meta__"]).decode())
        layers = {}
        for n, d in meta.pop("layers").items():
            arr = {k.split("/", 1)[1]: z[k] for k in z.files if k.startswith(n + "/")}
            layers[n] = LayerSpec(**d, **arr)
        state = {k.split("/", 1)[1]: z[k] for k in z.files if k.startswith("state/")}
        meta["state_scale"] = {k: tuple(v) for k, v in meta["state_scale"].items()}
        return cls(layers=layers, state_init=state, **meta)


def xnnpack_sigmoid_lut(in_scale: float, in_zp: int, out_scale: float, out_zp: int) -> np.ndarray:
    """XNNPACK's qs8 sigmoid lookup table, computed the way xnn_create_sigmoid_nc_qs8 does
    (float32: x = scale*(i - zp); y = sigmoid(x); q = lrintf(y / out_scale) + zp).
    Verified exhaustively against LiteRT for the stock scales (tests/test_stock_parity.py:
    test_sigmoid_lut_exhaustive)."""
    i = np.arange(-128, 128, dtype=np.int32)
    x = np.float32(in_scale) * (i - in_zp).astype(np.float32)
    with np.errstate(over="ignore"):
        y = np.where(x > 0, np.float32(1) / (np.float32(1) + np.exp(-x)),
                     np.float32(1) - np.float32(1) / (np.float32(1) + np.exp(x))).astype(np.float32)
    q = np.rint(y * (np.float32(1) / np.float32(out_scale))).astype(np.int64) + out_zp
    return np.clip(q, -128, 127).astype(np.int8)


def requant_multiplier(in_scale, w_scale, out_scale) -> np.ndarray:
    """XNNPACK per-channel requantisation scale: float32 (in_scale * w_scale) / out_scale."""
    return ((np.float32(in_scale) * np.asarray(w_scale, dtype=np.float32)).astype(np.float32)
            / np.float32(out_scale)).astype(np.float32)


def bias_scale(in_scale, w_scale) -> np.ndarray:
    """TFLite's int32 bias scale; equals stock's stored scales bit-for-bit."""
    return (np.float32(in_scale) * np.asarray(w_scale, dtype=np.float32)).astype(np.float32)


def extract_stock_spec(tflite_path: str | Path | bytes = STOCK_TFLITE) -> StockSpec:
    """Parse a stock-graph .tflite (path or bytes); asserts the expected layer wiring."""
    s = _schema()
    if isinstance(tflite_path, (bytes, bytearray)):
        raw, tflite_path = bytes(tflite_path), "<bytes>"
    else:
        raw = Path(tflite_path).read_bytes()
    model = s.Model.GetRootAs(raw, 0)
    sg = model.Subgraphs(0)
    ops = []
    op_versions = {}
    for i in range(sg.OperatorsLength()):
        op = sg.Operators(i)
        code = model.OperatorCodes(op.OpcodeIndex())
        name = _opname(s, code)
        ops.append(name)
        op_versions[name] = code.Version()

    def tq(t_idx: int, sub=sg):
        t = sub.Tensors(t_idx)
        q = t.Quantization()
        return t, q, q.ScaleAsNumpy().astype(np.float32), q.ZeroPointAsNumpy().astype(np.int64)

    def buffer_pos(t) -> tuple[int, int, int]:
        b = model.Buffers(t.Buffer())
        pos, n = _vector(b, _BUF_DATA)
        return t.Buffer(), pos, n

    # Which tensors share each buffer (conv1/dw1 zero biases share one).
    buf_users: dict[int, list[int]] = {}
    for ti in range(sg.TensorsLength()):
        buf_users.setdefault(sg.Tensors(ti).Buffer(), []).append(ti)

    tensor_to_layer = {v[2]: k for k, v in EXPECTED_LAYERS.items()}
    layers = {}
    for name, (opn, wt, bt, it, ot) in EXPECTED_LAYERS.items():
        idx = [i for i in range(len(ops)) if ops[i] == opn and sg.Operators(i).Outputs(0) == ot]
        assert len(idx) == 1, (name, idx)
        op = sg.Operators(idx[0])
        assert [op.Inputs(j) for j in range(op.InputsLength())] == [it, wt, bt], name
        opts_t = op.BuiltinOptionsType()
        relu, stride = False, 1
        if opn == "CONV_2D":
            o = s.Conv2DOptions()
            o.Init(op.BuiltinOptions().Bytes, op.BuiltinOptions().Pos)
            relu, stride = o.FusedActivationFunction() == s.ActivationFunctionType.RELU, o.StrideH()
        elif opn == "DEPTHWISE_CONV_2D":
            o = s.DepthwiseConv2DOptions()
            o.Init(op.BuiltinOptions().Bytes, op.BuiltinOptions().Pos)
            relu, stride = o.FusedActivationFunction() == s.ActivationFunctionType.RELU, o.StrideH()
            assert o.DepthMultiplier() == 1
        else:
            o = s.FullyConnectedOptions()
            o.Init(op.BuiltinOptions().Bytes, op.BuiltinOptions().Pos)
            relu = o.FusedActivationFunction() == s.ActivationFunctionType.RELU
        assert opts_t != 0
        w_t, w_qp, w_scale, w_zp = tq(wt)
        b_t, b_qp, b_sc, b_zp = tq(bt)
        _, _, in_s, in_zp = tq(it)
        _, _, out_s, out_zp = tq(ot)
        assert not w_zp.any() and not b_zp.any()
        assert w_t.Type() == s.TensorType.INT8 and b_t.Type() == s.TensorType.INT32
        shape = [int(x) for x in w_t.ShapeAsNumpy()]
        _, w_off, w_n = buffer_pos(w_t)
        b_buf, b_off, b_n = buffer_pos(b_t)
        w_q = np.frombuffer(raw, np.int8, w_n, w_off).reshape(shape).copy()
        b_q = np.frombuffer(raw, np.int32, b_n // 4, b_off).copy()
        w_scale_off, n_ws = _vector(w_qp, _QP_SCALE)
        b_scale_off, n_bs = _vector(b_qp, _QP_SCALE)
        assert n_ws == len(w_scale) and n_bs == len(b_sc) == len(b_q)
        np.testing.assert_array_equal(np.frombuffer(raw, np.float32, n_ws, w_scale_off), w_scale)
        kind = {"CONV_2D": "conv" if shape[1] > 1 else "pw", "DEPTHWISE_CONV_2D": "dw",
                "FULLY_CONNECTED": "fc"}[opn]
        assert (bias_scale(in_s[0], w_scale) == b_sc).all(), f"{name}: bias scale != in*w"
        shared = [tensor_to_layer.get(x, f"t{x}") for x in buf_users[b_buf] if x != bt]
        layers[name] = LayerSpec(
            name=name, kind=kind, op_index=idx[0], w_tensor=wt, b_tensor=bt, in_tensor=it, out_tensor=ot,
            relu=bool(relu), kernel=shape[1] if kind in ("conv", "dw") else 1, stride=int(stride),
            tfl_shape=shape, quantized_dim=w_qp.QuantizedDimension(), w_q=w_q, w_scale=w_scale,
            b_q=b_q, b_scale=b_sc, in_scale=float(in_s[0]), in_zp=int(in_zp[0]),
            out_scale=float(out_s[0]), out_zp=int(out_zp[0]), b_buffer=b_buf, w_off=w_off, b_off=b_off,
            w_scale_off=w_scale_off, b_scale_off=b_scale_off, b_buffer_shared_with=shared)

    # Subgraph 1 = CALL_ONCE initialiser: ASSIGN_VARIABLE(VAR_HANDLE(name), const).
    init = model.Subgraphs(1)
    state_init, state_scale = {}, {}
    handles = {}
    for i in range(init.OperatorsLength()):
        op = init.Operators(i)
        name = _opname(s, model.OperatorCodes(op.OpcodeIndex()))
        if name == "VAR_HANDLE":
            o = s.VarHandleOptions()
            o.Init(op.BuiltinOptions().Bytes, op.BuiltinOptions().Pos)
            handles[op.Outputs(0)] = o.SharedName().decode()
        elif name == "ASSIGN_VARIABLE":
            var, val = handles[op.Inputs(0)], op.Inputs(1)
            t, _q, sc, zp = tq(val, init)
            _, pos, n = buffer_pos(t)
            state_init[var] = np.frombuffer(raw, np.int8, n, pos).reshape(
                [int(x) for x in t.ShapeAsNumpy()]).copy()
            state_scale[var] = (float(sc[0]), int(zp[0]))
    _, _, in_s, in_zp = tq(INPUT_TENSOR)
    _, _, l_s, l_zp = tq(LOGIT_TENSOR)
    _, _, g_s, g_zp = tq(SIGMOID_TENSOR)
    _, _, o_s, o_zp = tq(OUTPUT_TENSOR)
    return StockSpec(
        path=str(tflite_path), sha256=hashlib.sha256(raw).hexdigest(), nbytes=len(raw),
        input_scale=float(in_s[0]), input_zp=int(in_zp[0]), layers=layers,
        logit_scale=float(l_s[0]), logit_zp=int(l_zp[0]), sigmoid_scale=float(g_s[0]),
        sigmoid_zp=int(g_zp[0]), output_scale=float(o_s[0]), output_zp=int(o_zp[0]),
        state_init=state_init, state_scale=state_scale, ops=ops, op_versions=op_versions)


# ---------------------------------------------------------------------------- patching


def symmetric_scale(w_torch: np.ndarray, per_channel: bool) -> np.ndarray:
    """float32 max|w| / 127 per output channel (dim 0) or per tensor. Same arithmetic as
    StockMixedNetQAT's dynamic weight scales."""
    a = np.abs(np.asarray(w_torch, dtype=np.float32))
    m = a.reshape(a.shape[0], -1).max(axis=1) if per_channel else np.array([a.max()], np.float32)
    m = np.maximum(m, np.float32(1e-8)).astype(np.float32)
    return (m / np.float32(127)).astype(np.float32)


def quantize_layer(L: LayerSpec, weight, bias, w_scale) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """float32 torch-layout weight/bias -> (int8 torch-layout weight, int32 bias, bias scale)."""
    w = np.asarray(weight, dtype=np.float32)
    w_scale = np.asarray(w_scale, dtype=np.float32)
    assert w.shape == L.w_q_torch.shape, (L.name, w.shape)
    assert w_scale.shape == L.w_scale.shape, (L.name, w_scale.shape)
    b = np.asarray(bias, dtype=np.float32).reshape(-1)
    for what, x in (("weight", w), ("bias", b), ("weight_scale", w_scale)):
        if not np.isfinite(x).all():
            raise ValueError(f"{L.name}.{what} has non-finite values")
    if not (w_scale > 0).all():
        raise ValueError(f"{L.name}.weight_scale must be > 0 (min {w_scale.min()})")
    w_q = np.clip(np.rint((w / L.scale_bcast(w_scale)).astype(np.float32)), -127, 127).astype(np.int8)
    b_scale = bias_scale(L.in_scale, w_scale)
    b_q = np.rint((b / b_scale).astype(np.float32)).astype(np.float64)
    if np.abs(b_q).max() > 2**30:
        # A near-dead channel (tiny w_scale) inflates the int32 bias; past 2**30 the
        # accumulator can wrap in the int8 kernels.
        raise ValueError(f"{L.name}.bias quantises to |b_q| = {np.abs(b_q).max():.3g} > 2**30")
    b_q = np.clip(b_q, -(2**31), 2**31 - 1).astype(np.int32)
    return w_q, b_q, b_scale


def _to_numpy(x):
    if hasattr(x, "detach"):
        x = x.detach().cpu().numpy()
    return np.asarray(x)


def patch_bytes(base: bytes, spec: StockSpec, state_dict: dict, update_weight_scales: bool = True) -> bytes:
    """Return `base` with the layers named in `state_dict` re-quantised and overwritten.

    For each layer present (`<name>.weight` and `<name>.bias` both required):
    - update_weight_scales=False: keep stock weight/bias scales; write int8/int32 only.
    - update_weight_scales=True: use `<name>.weight_scale` if given (e.g. exported by the
      QAT model), else symmetric max|w|/127; also write weight and bias scales.
    conv1 and dw1 biases share one zero buffer in stock; their biases must quantise to 0.
    """
    out = bytearray(base)
    sd = {k: _to_numpy(v) for k, v in state_dict.items()}
    written_bias: dict[int, np.ndarray] = {}
    for n, L in spec.layers.items():
        if f"{n}.weight" not in sd:
            continue
        if f"{n}.bias" not in sd:
            raise KeyError(f"{n}.bias missing (needed to re-quantise the bias)")
        if update_weight_scales:
            ws = sd.get(f"{n}.weight_scale")
            if ws is None:
                ws = symmetric_scale(sd[f"{n}.weight"], per_channel=len(L.w_scale) > 1)
        else:
            ws = L.w_scale
        w_q, b_q, b_scale = quantize_layer(L, sd[f"{n}.weight"], sd[f"{n}.bias"], ws)
        if L.b_buffer_shared_with:
            prev = written_bias.get(L.b_buffer)
            if b_q.any() or (prev is not None and prev.any()):
                raise ValueError(
                    f"{n}.bias quantises to non-zero values but its buffer {L.b_buffer} is shared "
                    f"with {L.b_buffer_shared_with}; in-place patching needs it to stay zero")
        written_bias[L.b_buffer] = b_q
        wt = L.to_tflite(w_q).astype(np.int8).tobytes()
        assert len(wt) == L.w_q.nbytes
        out[L.w_off:L.w_off + len(wt)] = wt
        out[L.b_off:L.b_off + b_q.nbytes] = b_q.astype("<i4").tobytes()
        if update_weight_scales:
            ws = np.asarray(ws, dtype="<f4")
            out[L.w_scale_off:L.w_scale_off + ws.nbytes] = ws.tobytes()
            out[L.b_scale_off:L.b_scale_off + b_scale.nbytes] = b_scale.astype("<f4").tobytes()
    assert len(out) == len(base)
    return bytes(out)


def delegation_signature(model: bytes | str | Path) -> dict:
    """Ops, op versions and XNNPACK partitioning as LiteRT applies them."""
    from ai_edge_litert.interpreter import Interpreter

    raw = Path(model).read_bytes() if not isinstance(model, (bytes, bytearray)) else bytes(model)
    it = Interpreter(model_content=raw, num_threads=1)
    it.allocate_tensors()
    nodes = it._get_ops_details()
    deleg = [n for n in nodes if n["op_name"] == "DELEGATE"]
    orig = [n for n in nodes if n["op_name"] != "DELEGATE"]
    deleg_out = {int(t) for n in deleg for t in n["outputs"]}
    producer = {int(t): n for n in orig for t in n["outputs"]}
    # Walk back from graph outputs through tensors the delegate does not produce.
    outside, need = set(), [int(t) for t in it._interpreter.OutputIndices()]
    while need:
        t = need.pop()
        if t in deleg_out or t not in producer:
            continue
        n = producer[t]
        if n["index"] not in outside:
            outside.add(n["index"])
            need.extend(int(x) for x in n["inputs"])
    s = _schema()
    m = s.Model.GetRootAs(raw, 0)
    versions = sorted({(_opname(s, m.OperatorCodes(i)), m.OperatorCodes(i).Version())
                       for i in range(m.OperatorCodesLength())})
    return {
        "n_ops": len(orig),
        "ops": [n["op_name"] for n in orig],
        "op_versions": versions,
        "n_partitions": len(deleg),
        "partitions": [(sorted(int(x) for x in n["inputs"]), sorted(int(x) for x in n["outputs"])) for n in deleg],
        "non_delegated": sorted(orig[i]["op_name"] for i in outside),
    }


def patch_tflite(base_tflite_path: str | Path, out_tflite_path: str | Path | None, state_dict: dict,
                 update_weight_scales: bool = True, verify: bool = True) -> dict:
    """Patch `state_dict` into a copy of `base_tflite_path`; write `out_tflite_path` (if given)
    only once verification (if enabled) has passed.

    With verify=True, re-extracts the patched spec (checks bias_scale == in*w bitwise and
    that the written values read back) and checks LiteRT loads it with the same 45 ops,
    op versions and single XNNPACK partition as the base. Returns a report dict with the
    patched bytes under "bytes".
    """
    base = Path(base_tflite_path).read_bytes()
    spec = extract_stock_spec(base_tflite_path)
    raw = patch_bytes(base, spec, state_dict, update_weight_scales)
    report = {"nbytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest(),
                  "identical_to_base": raw == base, "bytes": raw}
    if verify:
        pspec = extract_stock_spec(raw)
        sd = {k: _to_numpy(v) for k, v in state_dict.items()}
        for n, L in pspec.layers.items():
            if f"{n}.weight" not in sd:
                assert np.array_equal(L.w_q, spec.layers[n].w_q) and np.array_equal(L.b_q, spec.layers[n].b_q), n
                continue
            ws = L.w_scale if update_weight_scales else spec.layers[n].w_scale
            if update_weight_scales and f"{n}.weight_scale" in sd:
                assert np.array_equal(ws, np.asarray(sd[f"{n}.weight_scale"], np.float32)), n
            w_q, b_q, _ = quantize_layer(L, sd[f"{n}.weight"], sd[f"{n}.bias"], ws)
            assert np.array_equal(L.w_q_torch, w_q) and np.array_equal(L.b_q, b_q), f"{n} did not read back"
        sig_base, sig_new = delegation_signature(base), delegation_signature(raw)
        if sig_base != sig_new:
            raise RuntimeError(f"delegation changed:\nbase {sig_base}\nnew  {sig_new}")
        if sig_new["n_ops"] != N_OPS or sig_new["n_partitions"] != 1:
            raise RuntimeError(f"unexpected graph: {sig_new}")
        report["delegation"] = sig_new
    if out_tflite_path is not None:  # only after verification passed
        Path(out_tflite_path).parent.mkdir(parents=True, exist_ok=True)
        Path(out_tflite_path).write_bytes(raw)
    return report


# ---------------------------------------------------------------------------- repacking


def with_outputs(base: bytes, outputs: list[int]) -> bytes:
    """Re-serialise the model with subgraph 0 outputs replaced by `outputs` (tensor ids).
    Used only for tap models (tensor-66 extraction, intermediate parity), never deployed."""
    import flatbuffers

    s = _schema()
    m = s.ModelT.InitFromPackedBuf(bytearray(base), 0)
    m.subgraphs[0].outputs = list(outputs)
    b = flatbuffers.Builder(len(base) + 4096)
    b.Finish(m.Pack(b), file_identifier=b"TFL3")
    return bytes(b.Output())


def main() -> None:
    import argparse

    ap = argparse.ArgumentParser(description="Print the stock spec or save it as .npz")
    ap.add_argument("--tflite", default=str(STOCK_TFLITE))
    ap.add_argument("--save", help="write StockSpec .npz (loadable without LiteRT)")
    a = ap.parse_args()
    spec = extract_stock_spec(a.tflite)
    print(f"{a.tflite}: {spec.nbytes} bytes sha256 {spec.sha256[:16]} ops {len(spec.ops)}")
    print(f"input scale {spec.input_scale} zp {spec.input_zp}")
    for n, L in spec.layers.items():
        print(f"{n:6s} {L.kind:4s} op{L.op_index:<2d} w t{L.w_tensor} {L.tfl_shape} qdim{L.quantized_dim} "
              f"b t{L.b_tensor} buf{L.b_buffer}{' shared ' + str(L.b_buffer_shared_with) if L.b_buffer_shared_with else ''} "
              f"in t{L.in_tensor} ({L.in_scale:.6g},{L.in_zp}) out t{L.out_tensor} ({L.out_scale:.6g},{L.out_zp}) "
              f"relu={L.relu} k{L.kernel} s{L.stride} |b_q|max={np.abs(L.b_q).max()}")
    print(f"logit t67 ({spec.logit_scale}, {spec.logit_zp}) sigmoid t68 ({spec.sigmoid_scale}, "
          f"{spec.sigmoid_zp}) output t69 ({spec.output_scale}, {spec.output_zp})")
    for k, v in spec.state_init.items():
        u = np.unique(v)
        print(f"init {k} {list(v.shape)} values {u.tolist()} scale/zp {spec.state_scale[k]}")
    print(delegation_signature(a.tflite))
    if a.save:
        spec.save(a.save)
        print("saved", a.save)


if __name__ == "__main__":
    main()
