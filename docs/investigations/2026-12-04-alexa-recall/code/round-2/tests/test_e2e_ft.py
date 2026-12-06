"""Tests for e2e_ft (Inc 3 end-to-end fine-tuning): fold isolation, Stage-1/Stage-2
training updates, Role-1-only hard-negative mining, and the within-fold soup patch, on toy
data built in the test.

Needs torch, LiteRT and the stock model (STOCK_TFLITE, see stock_qat/README.md); every test
skips without them.

  STOCK_TFLITE=/path/to/alexa.tflite python -m pytest round-2/tests/test_e2e_ft.py
"""

from __future__ import annotations

import csv
import json
import pickle
import sys
from pathlib import Path

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

torch = pytest.importorskip("torch")
pytest.importorskip("ai_edge_litert")

from e2e_ft import prep_data, soup, train_e2e  # noqa: E402
from e2e_ft.common import (  # noqa: E402
    FULL_CONTEXT, L_WIN, N_OUT, ROLE1_SOURCES, check_source, is_train_entry, quantize_u16,
)
from stock_qat.flatbuf import STOCK_TFLITE, extract_stock_spec, patch_tflite  # noqa: E402

pytestmark = pytest.mark.skipif(not STOCK_TFLITE.exists(), reason=f"stock model not found at {STOCK_TFLITE}")


@pytest.fixture(scope="module")
def spec():
    return extract_stock_spec(STOCK_TFLITE)


@pytest.fixture(scope="module")
def spec_path(spec, tmp_path_factory):
    p = tmp_path_factory.mktemp("spec") / "stock_spec.npz"
    spec.save(p)
    return p


# ----------------------------------------------------------------------------- toy data


def _toy_dev(n: int = 24) -> list[dict]:
    rows = []
    for i in range(n):
        rows.append({"id": f"c{i:02d}", "label": "yes" if i % 2 == 0 else "no", "fold": i % 4,
                     "engine": "microWakeWord", "device": "Kitchen",
                     "subset": "near_miss" if i % 6 == 0 else "fired", "was_uncertain": "False",
                     "is_playback": "True" if i % 5 == 0 else "False", "zero_gaps": "False", "kind": "fired",
                     "score": "0.9", "threshold": "0.9"})
    return rows


class FakeSource:
    """In-memory Role-1 source that records which entries were read."""

    def __init__(self, n: int, T: int, seed: int):
        rng = np.random.default_rng(seed)
        self.x = rng.integers(0, 600, (n, T, 40)).astype(np.uint16)
        self.read: set[int] = set()

    def __len__(self):
        return len(self.x)

    def __getitem__(self, g):
        self.read.add(int(g))
        return self.x[int(g)]

    def batch(self, gs):
        return np.stack([self[int(g)] for g in gs])


def _make_data_dir(tmp: Path, spec) -> tuple[Path, Path]:
    rng = np.random.default_rng(0)
    dev = _toy_dev()
    csv_p = tmp / "dev_clips.csv"
    with open(csv_p, "w", newline="") as fh:
        w = csv.DictWriter(fh, fieldnames=list(dev[0]))
        w.writeheader()
        w.writerows(dev)
    real = {"ids": [], "kind": [], "copy": [], "lead_frames": [], "q": [], "aug": []}
    for r in dev:
        for j, kind in enumerate(["clean"] * 3 + ["aug"] * 2):
            T = int(rng.integers(240, 300))
            real["ids"].append(r["id"])
            real["kind"].append(kind)
            real["copy"].append((640, 800, 960)[j] if kind == "clean" else j - 3)
            real["lead_frames"].append(0)
            real["q"].append(rng.integers(-128, 40, (T, 40)).astype(np.int8))
            real["aug"].append({})
    dd = tmp / "data"
    (dd / "pools").mkdir(parents=True)
    with open(dd / "real.pkl", "wb") as fh:
        pickle.dump(real, fh)
    np.save(dd / "pools" / "synth_pos.q.npy", rng.integers(-128, 40, (16, 240, 40)).astype(np.int8))
    for s in ROLE1_SOURCES:
        for kind in ("random", "mined"):
            np.save(dd / "pools" / f"{s}.{kind}.q.npy", rng.integers(-128, 40, (20, L_WIN, 40)).astype(np.int8))
            np.save(dd / "pools" / f"{s}.{kind}.stock_logit.npy", rng.normal(-4, 1, (20, N_OUT)).astype(np.float32))
            np.save(dd / "pools" / f"{s}.{kind}.entry.npy", np.arange(1, 21) * 7 % 1000)
    return dd, csv_p


def _tiny_cfg(**kw):
    cfg = train_e2e.config("smoke", dict(steps1=3, steps2=2, warmup=1, bs_real_pos=4, bs_real_neg=4, bs_synth=4,
                                         bs_neg={"speech": 4, "dinner_party": 4, "no_speech": 4, "synth_neg": 2},
                                         mine_n={"speech": 5, "dinner_party": 5, "no_speech": 5}, lr1=1e-3, lr2=1e-3,
                                         mine_sub=1.0))
    cfg.update(kw)
    return cfg


@pytest.fixture()
def toy(tmp_path, spec, spec_path, monkeypatch):
    dd, csv_p = _make_data_dir(tmp_path, spec)
    srcs = {s: FakeSource(60, 300 if s == "synth_neg" else 330, i) for i, s in enumerate(ROLE1_SOURCES)}
    monkeypatch.setattr(prep_data, "role1_source", lambda name: (check_source(name), srcs[name])[1])
    monkeypatch.setattr(prep_data, "load_spec_io", lambda: (float(spec.input_scale), int(spec.input_zp)))
    data = train_e2e.Data(device="cpu", data_dir=dd, dev_csv=csv_p, spec_path=spec_path, load_eval=False)
    return data, srcs


# ----------------------------------------------------------------------------- fold isolation


@pytest.mark.parametrize("k", [0, 1, 2, 3])
def test_trainer_pools_exclude_fold_k(toy, k):
    data, _ = toy
    tr = train_e2e.Trainer(data, _tiny_cfg(), k, seed=1)
    fold_of = dict(zip(data.dev["id"], data.dev["fold"]))
    for lab in ("yes", "no"):
        rows = tr.pools[lab][0].cpu().numpy()
        assert len(rows)
        assert all(fold_of[data.real_ids[r]] != k for r in rows)
        assert all(dict(zip(data.dev["id"], data.dev["label"]))[data.real_ids[r]] == lab for r in rows)
    assert not {c for c in tr.used_ids if fold_of[c] == k}
    # every batch drawn comes from those rows
    for _ in range(5):
        rows, pr, _ = tr.pools["yes"]
        sel = torch.multinomial(pr, 8, replacement=True, generator=tr.g)
        assert all(fold_of[data.real_ids[int(r)]] != k for r in rows[sel])


# ----------------------------------------------------------------------------- training updates


def test_stage1_stage2_update_all_params_and_keep_shared_biases_zero(toy, tmp_path):
    data, srcs = toy
    cfg = _tiny_cfg()
    stock = train_e2e.make_model(data.spec_path, "cpu")
    before = {n: p.detach().clone() for n, p in stock.named_parameters()}
    assert len(before) == 18
    tr = train_e2e.train_fold(data, cfg, 2, seed=3, out=tmp_path / "f2", log=lambda s: None)
    after = dict(tr.m.named_parameters())
    assert set(after) == set(before)
    for n, p in after.items():
        assert torch.isfinite(p).all(), n
        assert not torch.equal(p.detach(), before[n]), f"{n} did not change"
    for n in ("conv1", "dw1"):
        assert torch.count_nonzero(getattr(tr.m, f"{n}_bias")) == 0
    st = np.load(tmp_path / "f2" / "state.npz")
    assert not st["conv1.bias"].any() and not st["dw1.bias"].any()
    s1 = np.load(tmp_path / "f2" / "state_stage1.npz")
    assert any(not np.array_equal(s1[n], st[n]) for n in st.files), "stage 2 changed nothing"
    hist = [h for h in tr.history if "layer_grad" in h]
    assert {h["stage"] for h in hist} == {1, 2}
    for h in hist:
        assert len(h["layer_grad"]) == 18 and all(np.isfinite(v) and v > 0 for v in h["layer_grad"].values())
    tm = json.loads((tmp_path / "f2" / "train_meta.json").read_text())
    assert tm["excluded_fold"] == 2 and set(tm["stage2_mined"]) == {"speech", "dinner_party", "no_speech"}


def test_stage_exports_ema_weights(toy):
    """decay 1.0: the EMA never leaves stock, so the exported weights are stock's even though
    the optimiser moved the raw weights; decay 0.0: the EMA is the last raw weights."""
    data, _ = toy
    tr = train_e2e.Trainer(data, _tiny_cfg(ema=1.0), 1, seed=1)
    stock = {n: p.detach().clone() for n, p in tr.m.named_parameters()}
    tr.run_stage(1)
    assert all(torch.equal(p.detach(), stock[n]) for n, p in tr.m.named_parameters())
    assert tr.history and tr.history[-1]["grad_norm"] > 0
    tr0 = train_e2e.Trainer(data, _tiny_cfg(ema=0.0), 1, seed=1)
    tr0.run_stage(1)
    assert any(not torch.equal(p.detach(), stock[n]) for n, p in tr0.m.named_parameters())


def test_spec_augment_masks_only_with_zero_point():
    g = torch.Generator().manual_seed(0)
    x = torch.randint(-100, 100, (64, 90, 40), dtype=torch.int8)
    y = train_e2e.spec_augment(x, 1.0, 8, 4, -128, g)
    changed = y != x
    assert changed.any()
    assert (y[changed] == -128).all()
    y0 = train_e2e.spec_augment(x, 0.0, 8, 4, -128, g)
    assert torch.equal(y0, x)


def test_quantize_u16_matches_model(spec_path):
    m = train_e2e.make_model(spec_path, "cpu")
    rng = np.random.default_rng(1)
    u = rng.integers(0, 1200, (5, 60, 40)).astype(np.uint16)
    ref = m.quantize_input(torch.from_numpy(u.astype(np.float32) * np.float32(0.0390625))).numpy()
    assert np.array_equal(quantize_u16(u, m.input_scale, m.input_zp), ref.astype(np.int8))


# ----------------------------------------------------------------------------- mining


def test_mining_touches_only_role1_training_entries(toy):
    data, srcs = toy
    stock = train_e2e.make_model(data.spec_path, "cpu").eval()
    excl = {"speech": np.array([1, 2, 3])}
    out = prep_data.mine_hard_negatives(stock, stock, {"speech": 6, "dinner_party": 6, "no_speech": 6}, exclude=excl,
                                        s_in=float(stock.input_scale), zp=int(stock.input_zp), log=lambda s: None)
    assert set(out) == {"speech", "dinner_party", "no_speech"}
    for s, d in out.items():
        assert len(d["entry"]) == 6 and is_train_entry(d["entry"]).all()
        assert not (srcs[s].read and any(e % 10 == 0 for e in srcs[s].read)), f"{s}: held-out entry read"
        assert d["q"].shape == (6, L_WIN, 40) and d["stock_logit"].shape == (6, N_OUT)
        # the window keeps the mined peak inside the 12 full-context outputs
        n_inf = srcs[s].x.shape[1] // 3
        assert ((d["start"] // 3 >= 0) & (d["start"] // 3 <= n_inf - N_OUT)).all()
    assert not set(out["speech"]["entry"]) & {1, 2, 3}
    assert not srcs["synth_neg"].read, "a source that was not asked for was read"
    # the peak found by scoring lies in the window's scored outputs
    d = out["no_speech"]
    peak, where = prep_data.score_entries(stock, srcs["no_speech"], d["entry"])
    rel = where - d["start"] // 3
    assert ((rel >= N_OUT - 12) & (rel < N_OUT)).all() or (d["start"] == 0).any()
    assert (where >= FULL_CONTEXT).all()


@pytest.mark.parametrize("bad", ["dinner_party_eval", "synth_negall", "role3", "role4a", "role4b", "holdout",
                                 "negatives_used", "synth_pos"])
def test_mining_rejects_non_role1_sources(bad):
    with pytest.raises(ValueError):
        check_source(bad)
    with pytest.raises(ValueError):
        prep_data.role1_source(bad)


def test_held_out_rule():
    e = np.arange(100)
    assert (is_train_entry(e) == (e % 10 != 0)).all()


# ----------------------------------------------------------------------------- soup


def _perturbed(spec_path, seed: int) -> dict:
    m = train_e2e.make_model(spec_path, "cpu")
    g = torch.Generator().manual_seed(seed)
    with torch.no_grad():
        for n, p in m.named_parameters():
            p.add_(torch.randn(p.shape, generator=g) * 0.05 * p.detach().abs().mean().clamp_min(1e-3))
    return train_e2e.float_state(m)


def test_soup_rejects_cross_fold(tmp_path, spec_path):
    dirs = []
    for s, k in ((1, 0), (2, 1)):
        d = tmp_path / f"s{s}" / f"f{k}"
        d.mkdir(parents=True)
        np.savez(d / "state.npz", **_perturbed(spec_path, s))
        (d / "train_meta.json").write_text(json.dumps({"excluded_fold": k, "train_ids_sha256": "x", "seed": s}))
        dirs.append(d)
    with pytest.raises(ValueError, match="never soup across folds"):
        soup.build_fold_soup(dirs, tmp_path / "soup" / "f0", 0)


def test_soup_patch_verifies_and_matches_litert(tmp_path, spec, spec_path):
    from eval.verify_model import verify_model
    from stock_qat.extract_features import Tensor66Extractor

    states = [_perturbed(spec_path, s) for s in (11, 12, 13)]
    avg = soup.soup_states(states)
    for n in avg:
        assert np.allclose(avg[n], np.mean([s[n] for s in states], 0), atol=1e-7)
    m = train_e2e.make_model(spec_path, "cpu").eval()
    m.load_numpy_state_dict(avg)
    sd = m.export_state_dict()
    out = tmp_path / "alexa.tflite"
    rep = patch_tflite(STOCK_TFLITE, out, sd, update_weight_scales=True, verify=True)
    assert rep["nbytes"] == STOCK_TFLITE.stat().st_size and not rep["identical_to_base"]
    assert rep["delegation"]["n_partitions"] == 1 and rep["delegation"]["n_ops"] == 45
    (tmp_path / "alexa.json").write_text((STOCK_TFLITE.with_suffix(".json")).read_text())
    vr = verify_model(out, tmp_path / "alexa.json", stock_path=STOCK_TFLITE)
    assert vr.ok, vr.to_dict()
    ex = Tensor66Extractor(out)
    rng = np.random.default_rng(5)
    diffs = n = 0
    for _ in range(4):
        q = rng.integers(-128, 60, (300, 40)).astype(np.int8)
        ex.reset()
        _, lite = ex.run_quantized(q)
        with torch.no_grad():
            p = m(torch.from_numpy(q[None]), return_logits=False)[0]
        tor = torch.round(p * 255).to(torch.uint8).numpy()
        diffs += int((lite != tor).sum())
        n += len(lite)
    assert n == 400 and diffs == 0


# ----------------------------------------------------------------------------- E5: warm-up and cold start


def test_positive_gate_ignores_the_warmup():
    """A spike before t = 33 (the device gate's warm-up) gives positives no credit under E5."""
    from head_exp.common import pos_gate_score

    p = torch.full((2, 98), 0.01)
    p[:, 10:30] = 0.99  # cold-start transient
    p[1, 80:90] = 0.99  # the real word
    n = torch.tensor([98, 98])
    old = pos_gate_score(p, train_e2e.out_mask(n, 98, 0), 5)
    new = pos_gate_score(p, train_e2e.out_mask(n, 98, 33), 5)
    assert old[0] > 0.9 and new[0] < 0.02
    assert new[1] > 0.9
    m = train_e2e.out_mask(torch.tensor([50]), 98, 33)[0]
    assert m[:33].sum() == 0 and m[33:50].all() and m[50:].sum() == 0
    assert train_e2e.config("E5_clean")["pos_min_t"] == 33


def test_role1_negatives_penalise_every_output():
    """Under E5 a cold-start spike on a Role-1 window (t < 48) is penalised by the gate BCE and
    the distillation; under E1-E4 it was not."""
    logit = torch.full((1, 60), -8.0, requires_grad=True)
    with torch.no_grad():
        logit[0, 5:15] = 4.0
    l0 = torch.full((1, 60), -8.0)
    bn_new, kd_new = train_e2e.neg_window_losses(logit, l0, 5, True)
    bn_old, kd_old = train_e2e.neg_window_losses(logit, l0, 5, False)
    assert bn_new.item() > 2.0 and kd_new.item() > 10.0
    assert bn_old.item() < 0.01 and kd_old.item() == 0.0
    (bn_new + kd_new).sum().backward()
    assert logit.grad[0, 5:15].abs().min() > 0
    assert train_e2e.config("E5_clean")["neg_all_frames"] is True


def test_lp_map_attenuates_only_mapped_values():
    table = torch.arange(-128, 128).repeat(40, 1)
    table[39] = (table[39] - 10).clamp(-128, 127)
    x = torch.randint(-100, 100, (3, 30, 40), dtype=torch.int8)
    y = train_e2e.lp_map(x, table)
    assert torch.equal(y[..., :39], x[..., :39])
    assert torch.equal(y[..., 39].long(), (x[..., 39].long() - 10).clamp(-128, 127))
