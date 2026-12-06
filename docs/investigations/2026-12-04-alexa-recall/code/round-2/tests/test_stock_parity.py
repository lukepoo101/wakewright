"""Parity tests for stock_qat (in-place patcher, int8 reference, QAT replica, tensor-66
extractor) on synthetic audio.

Needs the stock model: set STOCK_TFLITE to esphome/micro-wake-word-models' models/v2/alexa.tflite
(SHA-256 9011a815...723b; see stock_qat/README.md). Every test skips without it. LiteRT and
pymicro_features are required; the torch tests skip without torch.

  STOCK_TFLITE=/path/to/alexa.tflite python -m pytest round-2/tests/test_stock_parity.py
"""

from __future__ import annotations

import sys
from pathlib import Path

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

pytest.importorskip("ai_edge_litert")
pytest.importorskip("pymicro_features")

from stock_qat import int8_ref  # noqa: E402
from stock_qat.flatbuf import (  # noqa: E402
    STOCK_TFLITE,
    StockSpec,
    delegation_signature,
    extract_stock_spec,
    patch_bytes,
    patch_tflite,
    with_outputs,
)

pytestmark = pytest.mark.skipif(not STOCK_TFLITE.exists(), reason=f"stock model not found at {STOCK_TFLITE}")

N_CLIPS = 10


def synthetic_pcm(seed: int, seconds: float = 3.0) -> np.ndarray:
    """Deterministic int16 test audio: a quiet noise floor, a vowel-like harmonic burst with a
    pitch glide, a noise burst and a gap, at a random level."""
    rng = np.random.default_rng(seed)
    sr = 16000
    n = int(seconds * sr)
    t = np.arange(n) / sr
    x = rng.normal(0, 0.003, n)
    a, b = int(rng.uniform(0.2, 1.2) * sr), int(rng.uniform(1.6, 2.4) * sr)
    f0 = rng.uniform(110, 240) * (1 + 0.3 * (t[a:b] - t[a]))
    ph = 2 * np.pi * np.cumsum(f0) / sr
    env = np.sin(np.linspace(0, np.pi, b - a)) ** 2
    x[a:b] += env * sum((0.3 / k) * np.sin(k * ph) for k in range(1, 12))
    c = int(rng.uniform(2.5, 2.8) * sr)
    x[c : c + 1600] += rng.normal(0, 0.1, 1600)
    x[b : b + 800] = 0.0
    x *= 10 ** (rng.uniform(-12, 0) / 20)
    return np.clip(np.rint(x * 32767), -32768, 32767).astype(np.int16)


@pytest.fixture(scope="module")
def spec():
    return extract_stock_spec()


@pytest.fixture(scope="module")
def clips():
    """[(pcm, features)] for N_CLIPS synthetic clips."""
    from stock_qat.extract_features import features

    out = []
    for seed in range(N_CLIPS):
        pcm = synthetic_pcm(seed)
        out.append((pcm, features(pcm)))
    return out


def litert_run_q(raw: bytes, q: np.ndarray) -> np.ndarray:
    """Cold-start uint8 outputs of a .tflite (bytes) for int8 input (T, 40)."""
    from ai_edge_litert.interpreter import Interpreter

    it = Interpreter(model_content=raw, num_threads=1)
    it.allocate_tensors()
    i, o = it.get_input_details()[0]["index"], it.get_output_details()[0]["index"]
    n = len(q) // 3
    out = np.empty(n, np.uint8)
    for k in range(n):
        it.set_tensor(i, q[3 * k:3 * k + 3].reshape(1, 3, 40))
        it.invoke()
        out[k] = it.get_tensor(o).reshape(-1)[0]
    return out


def run_u8(raw: bytes, q: np.ndarray) -> np.ndarray:
    return litert_run_q(raw, q)


def perturb(sd: dict, layers: list[str], rel: float, seed: int) -> dict:
    rng = np.random.default_rng(seed)
    out = {k: v.copy() for k, v in sd.items()}
    for n in layers:
        w = out[f"{n}.weight"]
        out[f"{n}.weight"] = (w + rel * w.std() * rng.standard_normal(w.shape)).astype(np.float32)
        b = out[f"{n}.bias"]
        if b.any():  # conv1 / dw1 biases stay zero (shared buffer)
            out[f"{n}.bias"] = (b + rel * b.std() * rng.standard_normal(b.shape)).astype(np.float32)
    return out


def lut_sweep(spec) -> dict:
    """Drive every int8 logit through LiteRT's LOGISTIC: dense weight 0, bias chosen per
    target; compare with flatbuf.xnnpack_sigmoid_lut."""
    from stock_qat.flatbuf import requant_multiplier

    L = spec.layers["dense"]
    base = STOCK_TFLITE.read_bytes()
    M = float(requant_multiplier(L.in_scale, L.w_scale, L.out_scale)[0])
    lut = spec.sigmoid_lut()
    q = np.full((3, 40), -128, np.int8)
    bad, hit = [], 0
    for target in range(-128, 128):
        b_q = round((target - L.out_zp) / M)
        q67 = int(np.clip(np.rint(np.float32(b_q) * np.float32(M)) + L.out_zp, -128, 127))
        if q67 != target:
            continue
        sd = {"dense.weight": np.zeros((1, 320), np.float32),
              "dense.bias": np.array([b_q * L.b_scale[0]], np.float32)}
        raw = patch_bytes(base, spec, sd, update_weight_scales=False)
        got = int(litert_run_q(raw, q)[0])
        hit += 1
        if got != int(lut[target + 128]) + 128:
            bad.append((target, got, int(lut[target + 128]) + 128))
    return {"targets_hit": hit, "mismatches": bad}


def test_stock_structure(spec):
    sig = delegation_signature(STOCK_TFLITE)
    assert spec.nbytes == 55856
    assert sig["n_ops"] == 45 and sig["n_partitions"] == 1 and sig["non_delegated"] == ["QUANTIZE"]
    # 24,481 parameters counts the conv1 and dw1 zero biases separately (they share one buffer).
    assert sum(L.w_q.size + L.b_q.size for L in spec.layers.values()) == 24481
    assert spec.input_scale == np.float32(0.10196078568696976) and spec.input_zp == -128
    # Subgraph 1 initialises every stream state to its zero point (-128 = 0.0), not 0.
    assert len(spec.state_init) == 6
    for var, v in spec.state_init.items():
        assert (v == -128).all() and spec.state_scale[var][1] == -128
    for L in spec.layers.values():
        assert (L.b_scale == (np.float32(L.in_scale) * L.w_scale).astype(np.float32)).all()
    assert spec.layers["conv1"].b_buffer == spec.layers["dw1"].b_buffer
    assert not spec.layers["conv1"].b_q.any() and not spec.layers["dw1"].b_q.any()
    assert (spec.logit_scale, spec.logit_zp) == (np.float32(0.1895558089017868), 24)


def test_spec_save_load(spec, tmp_path):
    spec.save(tmp_path / "s.npz")
    s2 = StockSpec.load(tmp_path / "s.npz")
    for n, L in spec.layers.items():
        assert np.array_equal(L.w_q, s2.layers[n].w_q) and np.array_equal(L.w_scale, s2.layers[n].w_scale)
        assert L.w_off == s2.layers[n].w_off
    assert np.array_equal(spec.sigmoid_lut(), s2.sigmoid_lut())


@pytest.mark.parametrize("update", [True, False])
def test_roundtrip_byte_identical(spec, update, tmp_path):
    r = patch_tflite(STOCK_TFLITE, tmp_path / "rt.tflite", spec.state_dict(), update_weight_scales=update)
    assert r["identical_to_base"] and r["sha256"] == spec.sha256
    sd = {k: v for k, v in spec.state_dict().items() if not k.endswith("weight_scale")}
    assert patch_bytes(STOCK_TFLITE.read_bytes(), spec, sd, True) == STOCK_TFLITE.read_bytes()


def test_int8_ref_matches_xnnpack_every_tensor(spec, clips):
    taps = [69, 44, 48, 49, 53, 54, 58, 59, 62, 63, 66, 67, 68]
    raw = with_outputs(STOCK_TFLITE.read_bytes(), taps)
    assert delegation_signature(raw)["n_partitions"] == 1
    from ai_edge_litert.interpreter import Interpreter

    for _, f in clips[:4]:
        q = int8_ref.quantize_features(spec, f)
        ref = int8_ref.forward(spec, q)
        it = Interpreter(model_content=raw, num_threads=1)
        it.allocate_tensors()
        inp = it.get_input_details()[0]["index"]
        for k in range(len(q) // 3):
            it.set_tensor(inp, q[3 * k:3 * k + 3].reshape(1, 3, 40))
            it.invoke()
            for t in taps:
                np.testing.assert_array_equal(it.get_tensor(t).reshape(-1).astype(int),
                                              np.asarray(ref[t][k]).reshape(-1).astype(int), err_msg=f"t{t} k{k}")


def test_sigmoid_lut_exhaustive(spec):
    r = lut_sweep(spec)
    assert r["targets_hit"] == 256 and r["mismatches"] == []


def test_shared_bias_must_stay_zero(spec):
    sd = spec.state_dict()
    with pytest.raises(ValueError, match="shared"):
        patch_bytes(STOCK_TFLITE.read_bytes(), spec,
                    {"dw1.weight": sd["dw1.weight"], "dw1.bias": np.full(32, 0.05, np.float32)})


@pytest.mark.parametrize("update", [True, False])
def test_perturbed_patch_matches_int8_ref(spec, clips, update, tmp_path):
    sd = perturb(spec.state_dict(), list(spec.layers), 0.1, 5)
    if update:
        sd = {k: v for k, v in sd.items() if not k.endswith("weight_scale")}  # re-derive max|w|/127
    path = tmp_path / "p.tflite"
    r = patch_tflite(STOCK_TFLITE, path, sd, update_weight_scales=update)
    assert r["nbytes"] == spec.nbytes and not r["identical_to_base"]
    assert r["delegation"]["n_partitions"] == 1 and r["delegation"]["non_delegated"] == ["QUANTIZE"]
    pspec = extract_stock_spec(path)
    changed = any(not np.array_equal(pspec.layers[n].w_scale, spec.layers[n].w_scale) for n in spec.layers)
    assert changed == update
    raw = path.read_bytes()
    stock_raw = STOCK_TFLITE.read_bytes()
    moved = 0
    for _, f in clips:
        q = int8_ref.quantize_features(pspec, f)
        u8 = run_u8(raw, q)
        np.testing.assert_array_equal(u8, int8_ref.forward(pspec, q)[69])
        moved += int((u8 != run_u8(stock_raw, q)).sum())
    assert moved > 0


def test_tensor66_extractor_bit_exact(spec, clips):
    from stock_qat.extract_features import Tensor66Extractor

    ex = Tensor66Extractor()
    for pcm, f in clips:
        q66, u8, t = ex.run_clip(pcm)
        assert len(q66) == len(u8) == len(t) == len(f) // 3
        np.testing.assert_array_equal(u8, run_u8(STOCK_TFLITE.read_bytes(), int8_ref.quantize_features(spec, f)))
        np.testing.assert_array_equal(int8_ref.dense_from_feat66(spec, q66), u8)
        np.testing.assert_array_equal(q66, int8_ref.forward(spec, int8_ref.quantize_features(spec, f))[66])


# ------------------------------------------------------------------------------ torch


@pytest.fixture(scope="module")
def torch_mod():
    return pytest.importorskip("torch")


@pytest.mark.parametrize("mode", ["fixed", "dynamic"])
def test_qat_matches_int8_every_tensor(spec, clips, torch_mod, mode):
    from stock_qat.qat_model import StockMixedNetQAT

    m = StockMixedNetQAT(spec, mode)
    for _, f in clips:
        ref = int8_ref.forward(spec, int8_ref.quantize_features(spec, f))
        acts = m.int_activations(torch_mod.from_numpy(f))
        for t, v in ref.items():
            np.testing.assert_array_equal(acts[t], v.astype(np.int64), err_msg=f"t{t}")


def test_qat_perturbed_matches_patched_litert(spec, clips, torch_mod, tmp_path):
    from stock_qat.qat_model import StockMixedNetQAT

    m = StockMixedNetQAT(spec, "dynamic")
    m.load_numpy_state_dict(perturb(spec.state_dict(), list(spec.layers), 0.1, 9))
    path = tmp_path / "q.tflite"
    patch_tflite(STOCK_TFLITE, path, m.export_state_dict(), update_weight_scales=True)
    pspec = extract_stock_spec(path)
    raw = path.read_bytes()
    for _, f in clips:
        u8 = run_u8(raw, int8_ref.quantize_features(pspec, f))
        with torch_mod.no_grad():
            p = m(torch_mod.from_numpy(f)[None], return_logits=False)[0].double().numpy()
        np.testing.assert_array_equal(np.rint(p * 255).astype(int), u8.astype(int))
        # forward_head on the exact tensor 66 gives the same output
        q66 = int8_ref.forward(pspec, int8_ref.quantize_features(pspec, f))[66]
        with torch_mod.no_grad():
            ph = m.forward_head(torch_mod.from_numpy(q66)[None], return_logits=False)[0].double().numpy()
        np.testing.assert_array_equal(np.rint(ph * 255).astype(int), u8.astype(int))


def test_qat_gradients_flow(spec, clips, torch_mod):
    from stock_qat.qat_model import StockMixedNetQAT

    m = StockMixedNetQAT(spec, "fixed")
    x = torch_mod.from_numpy(np.stack([clips[0][1][:240], clips[1][1][:240]]))
    logits, feat = m(x, return_feat320=True)
    assert logits.shape == (2, 80) and feat.shape == (2, 80, 320)
    (logits.sum() + m(x, return_logits=False).sum()).backward()
    for n, p in m.named_parameters():
        assert p.grad is not None and p.grad.abs().sum() > 0, n
    assert not m.conv1_bias.requires_grad and not m.dw1_bias.requires_grad


# ------------------------------------------------------------------------- review fixes


def _bad_state(spec, case: str) -> dict:
    sd = {k: v.copy() for k, v in spec.state_dict().items() if k.startswith("pw1.")}
    if case == "nan_weight":
        sd["pw1.weight"][0, 0, 0] = np.nan
    elif case == "inf_bias":
        sd["pw1.bias"][3] = np.inf
    elif case == "nan_scale":
        sd["pw1.weight_scale"][5] = np.nan
    elif case == "zero_scale":
        sd["pw1.weight_scale"][5] = 0.0
    elif case == "negative_scale":
        sd["pw1.weight_scale"][5] = -sd["pw1.weight_scale"][5]
    elif case == "bias_blowup":  # near-dead channel: tiny scale, ordinary bias
        sd["pw1.weight"][7] = 1e-12
        sd["pw1.weight_scale"][7] = np.float32(1e-12 / 127)
        sd["pw1.bias"][7] = 0.5
    return sd


@pytest.mark.parametrize("case", ["nan_weight", "inf_bias", "nan_scale", "zero_scale", "negative_scale",
                                  "bias_blowup"])
def test_patch_rejects_invalid_values_and_writes_nothing(spec, case, tmp_path):
    out = tmp_path / "bad.tflite"
    with pytest.raises(ValueError):
        patch_tflite(STOCK_TFLITE, out, _bad_state(spec, case), update_weight_scales=True)
    assert not out.exists()


def test_failed_verification_leaves_no_file(spec, tmp_path, monkeypatch):
    import stock_qat.flatbuf as fb

    real = fb.delegation_signature
    calls = []

    def fake(model):
        sig = real(model)
        calls.append(1)
        return sig if len(calls) == 1 else {**sig, "n_partitions": 2}  # base ok, patched "changed"

    monkeypatch.setattr(fb, "delegation_signature", fake)
    out = tmp_path / "p.tflite"
    sd = {k: v for k, v in spec.state_dict().items() if k.startswith("dense.")}
    sd["dense.weight"] = sd["dense.weight"] * 1.05
    with pytest.raises(RuntimeError, match="delegation changed"):
        fb.patch_tflite(STOCK_TFLITE, out, sd)
    assert not out.exists()


def test_dynamic_scale_max_weight_gets_full_gradient(spec, torch_mod):
    from stock_qat.qat_model import StockMixedNetQAT

    torch = torch_mod
    for mode in ("dynamic", "fixed"):
        m = StockMixedNetQAT(spec, mode)
        for n in spec.layers:
            w = getattr(m, f"{n}_weight")
            w_fq = m._quant_params(n)[0]
            r = torch.randn_like(w)
            (g,) = torch.autograd.grad((w_fq * r).sum(), w)
            flat = w.detach().abs().reshape(w.shape[0], -1)
            is_max = (flat == flat.amax(1, keepdim=True)).reshape(w.shape)
            if not m.meta[n]["per_channel"]:
                is_max = w.detach().abs() == w.detach().abs().max()
            assert is_max.any()
            if mode == "dynamic":  # every weight, including each channel's max, gets exactly 1x
                assert torch.equal(g, r), n
            else:  # fixed scales: stock max weights sit exactly on the +-127 * scale bound
                assert torch.equal(g[~is_max], r[~is_max]), n


@pytest.mark.parametrize("t", [0, 1, 2])
def test_short_sequences_are_empty(spec, torch_mod, t):
    from stock_qat.qat_model import StockMixedNetQAT

    feats = np.zeros((t, 40), np.float32)
    out = int8_ref.forward(spec, int8_ref.quantize_features(spec, feats))
    assert out[69].shape == (0,) and out[66].shape == (0, 320)
    m = StockMixedNetQAT(spec, "fixed")
    x = torch_mod.from_numpy(np.zeros((2, t, 40), np.float32))
    logits, feat = m(x, return_feat320=True)
    assert logits.shape == (2, 0) and feat.shape == (2, 0, 320)
    assert m(x, return_logits=False).shape == (2, 0)


def test_forward_head_float_input_clamped_to_int8(spec, torch_mod):
    from stock_qat.qat_model import StockMixedNetQAT

    torch = torch_mod
    m = StockMixedNetQAT(spec, "fixed")
    s = float(spec.layers["dense"].in_scale)
    over = torch.full((1, 2, 320), 1000 * s)  # far above the int8 range
    top = torch.full((1, 2, 320), 127, dtype=torch.int8)
    under = torch.full((1, 2, 320), -1000 * s)
    bottom = torch.full((1, 2, 320), -128, dtype=torch.int8)
    with torch.no_grad():
        assert torch.equal(m.forward_head(over, False), m.forward_head(top, False))
        assert torch.equal(m.forward_head(under, False), m.forward_head(bottom, False))


def test_load_rejects_nonzero_shared_bias(spec, torch_mod):
    from stock_qat.qat_model import StockMixedNetQAT

    m = StockMixedNetQAT(spec, "fixed")
    with pytest.raises(ValueError, match="zero"):
        m.load_numpy_state_dict({"conv1.bias": np.full(32, 0.01, np.float32)})
