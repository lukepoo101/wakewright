"""Fixed-scale QAT replica of the stock alexa.tflite in PyTorch (needs torch + numpy only).

Every activation is fake-quantised at stock's exact (scale, zero_point); weights are
per-channel (dense: per-tensor) symmetric int8, biases int32 at in_scale * w_scale.

The forward value is computed exactly as LiteRT/XNNPACK computes it: an integer path in
float64 (exact for any int32 accumulator) followed by XNNPACK's fp32 requantisation, so
the outputs equal the int8 model's bit-for-bit. Gradients use the straight-through
estimator: they flow through the float32 path (dequantised weights and activations),
clipped where the quantised value saturates. Fused ReLU is the clamp at zp = -128.

Streaming is replaced by left zero-padding (all six stream states initialise to int8
-128 = zero_point = 0.0 in subgraph 1). Inference n uses feature frames [3n-2, 3n+3).

Weight scales: "fixed" keeps stock's per-channel scales (weights clip at +-127 * scale);
"dynamic" recomputes max|w|/127 each step, as flatbuf.symmetric_scale does. Either way
`export_state_dict()` feeds `flatbuf.patch_tflite(..., update_weight_scales=True)`.

conv1 and dw1 biases are zero in stock and share one FlatBuffer buffer, so they are
frozen at zero (in-place patching cannot store separate non-zero values).
"""

from __future__ import annotations

from pathlib import Path

import numpy as np
import torch
import torch.nn.functional as F
from torch import nn

from .flatbuf import LAYER_NAMES, StockSpec

F32, F64 = torch.float32, torch.float64
_STREAM_OF = {"dw1": "stream_7/states", "dw2": "stream_8/states", "dw3": "stream_9/states",
              "dw4": "stream_10/states"}


def _t(x, dtype=F32):
    return torch.as_tensor(np.asarray(x), dtype=dtype)


class StockMixedNetQAT(nn.Module):
    def __init__(self, spec: StockSpec | str | Path, weight_scale_mode: str = "fixed"):
        super().__init__()
        if not isinstance(spec, StockSpec):
            spec = StockSpec.load(spec)
        assert weight_scale_mode in ("fixed", "dynamic")
        self.weight_scale_mode = weight_scale_mode
        for var, init in spec.state_init.items():
            assert (init == spec.state_scale[var][1]).all(), f"{var} does not start at its zero point"
        self.input_scale, self.input_zp = spec.input_scale, spec.input_zp
        self.meta = {}
        self.zero_bias_layers = {n for n in LAYER_NAMES if spec.layers[n].b_buffer_shared_with}
        for n in LAYER_NAMES:
            L = spec.layers[n]
            self.meta[n] = {"kind": L.kind, "kernel": L.kernel, "stride": L.stride, "relu": L.relu, "in_zp": L.in_zp,
                                "out_zp": L.out_zp, "per_channel": len(L.w_scale) > 1}
            self.register_parameter(f"{n}_weight", nn.Parameter(_t(L.weight)))
            if L.b_buffer_shared_with:
                assert not L.b_q.any()
                self.register_buffer(f"{n}_bias", _t(L.bias))
            else:
                self.register_parameter(f"{n}_bias", nn.Parameter(_t(L.bias)))
            self.register_buffer(f"{n}_wscale", _t(L.w_scale))
            self.register_buffer(f"{n}_in_scale", _t(np.float32(L.in_scale)))
            self.register_buffer(f"{n}_out_scale", _t(np.float32(L.out_scale)))
        self.register_buffer("sigmoid_lut", torch.as_tensor(spec.sigmoid_lut().astype(np.int64)))
        self.sigmoid_zp, self.output_zp = spec.sigmoid_zp, spec.output_zp

    # ------------------------------------------------------------------ quantisers
    def weight_scale(self, n: str) -> torch.Tensor:
        if self.weight_scale_mode == "fixed":
            return getattr(self, f"{n}_wscale")
        w = getattr(self, f"{n}_weight").detach().abs()
        m = w.reshape(w.shape[0], -1).amax(1) if self.meta[n]["per_channel"] else w.amax().reshape(1)
        return torch.clamp(m.to(F32), min=1e-8) / torch.tensor(127.0, dtype=F32, device=m.device)

    def _bc(self, n, s):
        nd = 2 if self.meta[n]["kind"] == "fc" else 3
        return s.reshape((-1,) + (1,) * (nd - 1)) if s.numel() > 1 else s.reshape((1,) * nd)

    def _quant_params(self, n: str):
        """(float STE weight, int weight f64, float STE bias, int bias f64, requant multiplier)."""
        w = getattr(self, f"{n}_weight")
        b = getattr(self, f"{n}_bias")
        s = self.weight_scale(n)
        sb = self._bc(n, s)
        w_int = torch.clamp(torch.round(w.detach() / sb), -127, 127)
        # Fixed scales: weights saturate at +-127 * scale, so clip the STE there. Dynamic
        # scales always fit max|w|; a clamp at exactly that bound would halve or zero the
        # gradient of each channel's largest weight.
        wc = w if self.weight_scale_mode == "dynamic" else torch.maximum(torch.minimum(w, 127 * sb), -127 * sb)
        w_fq = wc + (w_int * sb - wc).detach()
        s_in = getattr(self, f"{n}_in_scale")
        b_scale = s_in * s  # float32, as TFLite stores it
        b_int = torch.clamp(torch.round(b.detach() / b_scale).to(F64), -(2.0**31), 2.0**31 - 1)
        b_fq = b + (b_int.to(F32) * b_scale - b).detach()
        M = (s_in * s) / getattr(self, f"{n}_out_scale")
        return w_fq, w_int.to(F64), b_fq, b_int.to(F64), M

    def _requant(self, n, y, acc, M, chan_dim):
        """Exact XNNPACK requantisation of `acc` with an STE around the float result `y`."""
        m = self.meta[n]
        shape = [1] * acc.dim()
        shape[chan_dim] = -1
        q = torch.round(acc.to(F32) * M.reshape(shape)) + m["out_zp"]
        lo = max(m["out_zp"] if m["relu"] else -128, -128)
        q = torch.clamp(q, lo, 127)
        so = getattr(self, f"{n}_out_scale")
        y_exact = (q - m["out_zp"]) * so
        yc = torch.clamp(y, (lo - m["out_zp"]) * so, (127 - m["out_zp"]) * so)
        return yc + (y_exact - yc).detach(), (q - m["out_zp"]).to(F64)

    # ------------------------------------------------------------------ layers
    def _conv(self, n, x, xi):
        """x: float [B, C, N'] dequantised (STE), xi: int-valued f64 centred input."""
        m = self.meta[n]
        w, wi, b, bi, M = self._quant_params(n)
        if m["kind"] in ("conv", "dw"):
            pad = m["kernel"] - (3 if m["kind"] == "conv" else 1)
            x, xi = F.pad(x, (pad, 0)), F.pad(xi, (pad, 0))
        groups = x.shape[1] if m["kind"] == "dw" else 1
        y = F.conv1d(x, w, b, stride=m["stride"], groups=groups)
        acc = F.conv1d(xi, wi, bi, stride=m["stride"], groups=groups)
        return self._requant(n, y, acc, M, 1)

    def quantize_input(self, feats: torch.Tensor) -> torch.Tensor:
        """float features -> int8 values (as float tensor), exactly as int8_ref.quantize_features."""
        q = torch.round(feats.to(F32) / torch.tensor(self.input_scale, dtype=F32, device=feats.device)
                        + torch.tensor(float(self.input_zp), dtype=F32, device=feats.device))
        return torch.clamp(q, -128, 127)

    def backbone(self, x: torch.Tensor):
        """[B, T, 40] features (float) or int8 values (integer dtype) -> (feat320 float STE
        [B, N, 320], centred int feat320 f64), N = T // 3."""
        q = x.to(F32) if not torch.is_floating_point(x) else self.quantize_input(x)
        n = q.shape[1] // 3
        if n == 0:  # fewer than 3 frames: no inference
            empty = q.new_zeros((q.shape[0], 0, 320))
            return empty, empty.to(F64)
        q = q[:, : 3 * n].transpose(1, 2)  # [B, 40, 3N]
        xi = (q - self.input_zp).to(F64)
        h = xi.to(F32) * self.conv1_in_scale
        h, hi = self._conv("conv1", h, xi)
        for i in (1, 2, 3, 4):
            h, hi = self._conv(f"dw{i}", h, hi)
            h, hi = self._conv(f"pw{i}", h, hi)
        # stream_11 + flatten: 5 newest frames, oldest first, index = frame * 64 + channel.
        h, hi = F.pad(h, (4, 0)), F.pad(hi, (4, 0))
        b = h.shape[0]
        feat = h.unfold(2, 5, 1).permute(0, 2, 3, 1).reshape(b, n, 320)
        feati = hi.unfold(2, 5, 1).permute(0, 2, 3, 1).reshape(b, n, 320)
        return feat, feati

    def forward_head(self, feat320: torch.Tensor, return_logits: bool = True, feat_int=None):
        """Dense + logistic on tensor 66. `feat320`: int8 values (integer dtype, e.g. from
        extract_features) or dequantised floats [B, N, 320]."""
        zp = self.meta["dense"]["in_zp"]
        s_in = self.dense_in_scale
        if not torch.is_floating_point(feat320):
            feat_int = (feat320.to(F64) - zp)
            feat320 = feat_int.to(F32) * s_in
        elif feat_int is None:
            feat_int = torch.clamp(torch.round(feat320.detach() / s_in).to(F64), -128 - zp, 127 - zp)
        w, wi, b, bi, M = self._quant_params("dense")
        y = F.linear(feat320, w, b)
        acc = F.linear(feat_int, wi, bi)
        logit, q67c = self._requant("dense", y, acc, M, -1)
        logit, q67c = logit[..., 0], q67c[..., 0]
        if return_logits:
            return logit
        q67 = (q67c + self.meta["dense"]["out_zp"]).long()
        q68 = self.sigmoid_lut[q67 + 128]
        p_exact = (q68 - self.sigmoid_zp + self.output_zp).to(F32) / 255.0
        p = torch.sigmoid(logit)
        return p + (p_exact - p).detach()

    def forward(self, x: torch.Tensor, return_logits: bool = True, return_feat320: bool = False):
        """[B, T, 40] -> logits (dequantised int8 tensor 67) or probabilities (uint8/255,
        the deployed model's output) [B, T // 3]; optionally also the float tensor-66 [B, N, 320]."""
        feat, feati = self.backbone(x)
        out = self.forward_head(feat, return_logits, feat_int=feati)
        return (out, feat) if return_feat320 else out

    @torch.no_grad()
    def int_activations(self, x: torch.Tensor) -> dict:
        """int8 activations keyed by tensor id (44..69) for one sequence [T, 40]; for
        pinpointing parity differences against int8_ref / LiteRT."""
        acts = {}
        q = x.to(F32) if not torch.is_floating_point(x) else self.quantize_input(x)
        q = q[None] if q.dim() == 2 else q
        n = q.shape[1] // 3
        xi = (q[:, : 3 * n].transpose(1, 2) - self.input_zp).to(F64)
        h, hi = self._conv("conv1", xi.to(F32) * self.conv1_in_scale, xi)
        ids = {"conv1": 44, "dw1": 48, "pw1": 49, "dw2": 53, "pw2": 54, "dw3": 58, "pw3": 59, "dw4": 62, "pw4": 63}
        acts[44] = hi + self.meta["conv1"]["out_zp"]
        for i in (1, 2, 3, 4):
            for n_ in (f"dw{i}", f"pw{i}"):
                h, hi = self._conv(n_, h, hi)
                acts[ids[n_]] = hi + self.meta[n_]["out_zp"]
        feat, feati = self.backbone(x if x.dim() == 3 else x[None])
        acts[66] = feati + self.meta["dense"]["in_zp"]
        logit = self.forward_head(feat, True, feat_int=feati)
        q67 = torch.round(logit / self.dense_out_scale).long() + self.meta["dense"]["out_zp"]
        acts[67] = q67
        acts[68] = self.sigmoid_lut[q67 + 128]
        acts[69] = acts[68] - self.sigmoid_zp + self.output_zp
        return {k: (v.transpose(1, 2) if v.dim() == 3 and k != 66 else v)[0].cpu().numpy().astype(np.int64)
                for k, v in acts.items()}

    @torch.no_grad()
    def export_state_dict(self) -> dict:
        """numpy state dict (torch layout) for flatbuf.patch_tflite(update_weight_scales=True)."""
        sd = {}
        for n in LAYER_NAMES:
            sd[f"{n}.weight"] = getattr(self, f"{n}_weight").detach().cpu().numpy().astype(np.float32)
            sd[f"{n}.bias"] = getattr(self, f"{n}_bias").detach().cpu().numpy().astype(np.float32)
            sd[f"{n}.weight_scale"] = self.weight_scale(n).cpu().numpy().astype(np.float32)
        return sd

    @torch.no_grad()
    def load_numpy_state_dict(self, sd: dict) -> None:
        """Load a flatbuf-style state dict (e.g. StockSpec.state_dict() or a perturbed one)."""
        for n in LAYER_NAMES:
            if f"{n}.weight" in sd:
                getattr(self, f"{n}_weight").copy_(_t(sd[f"{n}.weight"]))
            if f"{n}.bias" in sd:
                if n in self.zero_bias_layers and np.asarray(sd[f"{n}.bias"]).any():
                    raise ValueError(f"{n}.bias must stay zero (buffer shared in the stock FlatBuffer)")
                getattr(self, f"{n}_bias").copy_(_t(sd[f"{n}.bias"]))
            if f"{n}.weight_scale" in sd and self.weight_scale_mode == "fixed":
                getattr(self, f"{n}_wscale").copy_(_t(sd[f"{n}.weight_scale"]))
