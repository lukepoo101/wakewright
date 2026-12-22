"""Pure-numpy integer forward pass of the stock streaming model (numpy only).

Runs a whole feature sequence at once. Streaming is equivalent to left-padding each
stream with its CALL_ONCE initial state (int8 -128 = zero_point, i.e. 0.0) and sliding
the kernels; inference n sees feature frames [3n-2, 3n+3).

Arithmetic follows XNNPACK's qs8 kernels (what LiteRT runs on CPU): int32 accumulation
of (q_in - zp_in) * q_w + q_b, then fp32 requantisation
    q_out = clamp(rint(float32(acc) * M) + zp_out),  M = float32(s_in * s_w) / s_out,
round-half-to-even, fused ReLU as a clamp at zp_out. LOGISTIC is XNNPACK's lookup table.
"""

from __future__ import annotations

import numpy as np

from .flatbuf import StockSpec, requant_multiplier


def quantize_features(spec: StockSpec, feats: np.ndarray) -> np.ndarray:
    """float (T, 40) frontend features -> int8: float32 f / scale + zero_point, rounded half
    to even and clipped, the same arithmetic as the deployed input quantisation."""
    q = np.rint((np.asarray(feats, np.float32) / np.float32(spec.input_scale)).astype(np.float32)
                + np.float32(spec.input_zp))
    return np.clip(q, -128, 127).astype(np.int8)


def _windows(x: np.ndarray, k: int, stride: int = 1) -> np.ndarray:
    """x (T', C) -> (N, k, C) sliding windows."""
    w = np.lib.stride_tricks.sliding_window_view(x, k, axis=0)  # (T'-k+1, C, k)
    return w[::stride].transpose(0, 2, 1)


def _requant(acc: np.ndarray, L, w_scale=None) -> np.ndarray:
    M = requant_multiplier(L.in_scale, L.w_scale if w_scale is None else w_scale, L.out_scale)
    q = np.rint(acc.astype(np.float32) * M) + L.out_zp
    lo = L.out_zp if L.relu else -128
    return np.clip(q, max(lo, -128), 127).astype(np.int8)


def _pad(xc: np.ndarray, spec: StockSpec, var: str, zp: int) -> np.ndarray:
    init = spec.state_init[var].reshape(-1, xc.shape[1]).astype(np.int32) - zp
    return np.concatenate([init, xc], axis=0)


def forward(spec: StockSpec, q_in: np.ndarray, layers: dict | None = None) -> dict:
    """int8 input (T, 40) -> dict of int8 activations keyed by tensor id (44 .. 68) plus
    69 (uint8 output). `layers` optionally overrides {name: (w_q_torch int8, b_q int32,
    w_scale)} to evaluate patched weights without a file."""
    L = spec.layers
    get = lambda n: layers[n] if layers and n in layers else (L[n].w_q_torch, L[n].b_q, L[n].w_scale)
    out = {}
    q_in = np.asarray(q_in, np.int8)
    n = len(q_in) // 3
    if n == 0:  # fewer than 3 frames: no inference
        out = {t: np.zeros((0, c), np.int8) for t, c in ((44, 32), (48, 32), (49, 64), (53, 64), (54, 64),
                                                         (58, 64), (59, 64), (62, 64), (63, 64), (66, 320))}
        out.update({67: np.zeros(0, np.int8), 68: np.zeros(0, np.int8), 69: np.zeros(0, np.uint8)})
        return out
    x = q_in[: 3 * n].astype(np.int32) - spec.input_zp
    x = _pad(x, spec, "stream_6/states", spec.input_zp)
    w, b, ws = get("conv1")  # [O, I, K]
    acc = np.einsum("nki,oik->no", _windows(x, 5, 3)[:n], w.astype(np.int32)) + b
    out[44] = q = _requant(acc, L["conv1"], ws)
    seq = [("dw1", "stream_7/states"), ("pw1", None), ("dw2", "stream_8/states"), ("pw2", None),
           ("dw3", "stream_9/states"), ("pw3", None), ("dw4", "stream_10/states"), ("pw4", None)]
    for name, var in seq:
        Ly = L[name]
        w, b, ws = get(name)
        xc = q.astype(np.int32) - Ly.in_zp
        if var is not None:  # depthwise, weight [C, 1, K]
            xc = _pad(xc, spec, var, Ly.in_zp)
            acc = np.einsum("nkc,ck->nc", _windows(xc, Ly.kernel), w[:, 0, :].astype(np.int32)) + b
        else:  # pointwise, weight [O, I, 1]
            acc = xc @ w[:, :, 0].astype(np.int32).T + b
        out[Ly.out_tensor] = q = _requant(acc, Ly, ws)
    # stream_11 + flatten: 5 newest frames of t63, oldest first.
    zp63 = L["pw4"].out_zp
    xc = _pad(q.astype(np.int32) - zp63, spec, "stream_11/states", zp63)
    feat = _windows(xc, 5).reshape(n, 320) + zp63
    out[66] = feat.astype(np.int8)
    w, b, ws = get("dense")
    acc = (feat.astype(np.int32) - L["dense"].in_zp) @ w.astype(np.int32).T + b
    out[67] = q67 = _requant(acc, L["dense"], ws)[:, 0]
    out[68] = q68 = spec.sigmoid_lut()[q67.astype(np.int32) + 128]
    out[69] = (q68.astype(np.int32) - spec.sigmoid_zp + spec.output_zp).astype(np.uint8)
    return out


def dense_from_feat66(spec: StockSpec, q66: np.ndarray, layer=None) -> np.ndarray:
    """Stock (or given (w_q, b_q, w_scale)) int8 dense + logistic on tensor 66 -> uint8 output."""
    L = spec.layers["dense"]
    w, b, ws = layer if layer is not None else (L.w_q_torch, L.b_q, L.w_scale)
    acc = (np.asarray(q66, np.int32) - L.in_zp) @ np.asarray(w, np.int32).T + b
    q67 = _requant(acc, L, ws)[:, 0]
    q68 = spec.sigmoid_lut()[q67.astype(np.int32) + 128]
    return (q68.astype(np.int32) - spec.sigmoid_zp + spec.output_zp).astype(np.uint8)
