"""Tests for head_exp (Inc 2 head fine-tuning): fold isolation, the soft clip scores, and
exact parity of a patched-head .tflite, on toy tables and synthetic features.

Needs numpy, pandas and pytest. The torch tests skip without torch; the patched-head test
also needs LiteRT and the stock model (STOCK_TFLITE, see stock_qat/README.md) and skips
without them.

  STOCK_TFLITE=/path/to/alexa.tflite python -m pytest round-2/tests/test_head_exp.py
"""

from __future__ import annotations

import sys
from pathlib import Path

import numpy as np
import pandas as pd
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from head_exp.common import (  # noqa: E402
    assert_fold_isolated,
    fold_eval_ids,
    fold_train_ids,
    load_dev_csv,
    real_rows_for_fold,
)
from stock_qat.flatbuf import STOCK_TFLITE, extract_stock_spec, patch_tflite  # noqa: E402


def toy_dev() -> pd.DataFrame:
    rng = np.random.default_rng(0)
    n = 40
    return pd.DataFrame({"id": [f"c{i:02d}" for i in range(n)], "fold": np.arange(n) % 4,
                         "label": rng.choice(["yes", "no"], n), "subset": "fired"})


# ----------------------------------------------------------------------------- fold isolation


@pytest.mark.parametrize("k", [0, 1, 2, 3])
def test_fold_train_ids_exclude_fold_k(k):
    dev = toy_dev()
    ids = fold_train_ids(dev, k)
    fold_of = dict(zip(dev.id, dev.fold))
    assert ids and all(fold_of[c] != k for c in ids)
    assert set(ids) | set(fold_eval_ids(dev, k)) == set(dev.id)
    assert not set(ids) & set(fold_eval_ids(dev, k))


@pytest.mark.parametrize("k", [0, 1, 2, 3])
@pytest.mark.parametrize("use_aug", [False, True])
def test_real_rows_never_include_fold_k(k, use_aug):
    dev = toy_dev()
    # clean rows (3 offsets per clip) then augmented copies (2 per clip), as in train_head.Data
    real_ids = [c for c in dev.id for _ in range(3)] + [c for c in dev.id for _ in range(2)]
    real_aug = [False] * (3 * len(dev)) + [True] * (2 * len(dev))
    rows = real_rows_for_fold(real_ids, real_aug, dev, k, use_aug)
    fold_of = dict(zip(dev.id, dev.fold))
    for lab in ("yes", "no"):
        for i in rows[lab]:
            assert fold_of[real_ids[i]] != k
            assert (dev.set_index("id").label[real_ids[i]]) == lab
            assert use_aug or not real_aug[i]
    assert set(rows["used_ids"]) == set(fold_train_ids(dev, k))


def test_fold_leak_and_unknown_ids_raise():
    dev = toy_dev()
    with pytest.raises(AssertionError, match="fold-1 clips"):
        assert_fold_isolated(dev, 1, ["c01", "c02"])
    with pytest.raises(AssertionError, match="not dev clips"):
        assert_fold_isolated(dev, 1, ["c02", "holdout-clip"])
    bad = toy_dev()
    bad["holdout"] = False
    bad.loc[3, "holdout"] = True
    with pytest.raises(AssertionError, match="holdout"):
        fold_train_ids(bad, 0)


def test_load_dev_csv_matches_pandas(tmp_path):
    dev = toy_dev()
    dev["was_uncertain"] = [i % 5 == 0 for i in range(len(dev))]
    p = tmp_path / "d.csv"
    dev.to_csv(p, index=False)
    cols = load_dev_csv(p)
    assert cols["fold"].dtype.kind == "i" and cols["was_uncertain"].dtype == bool
    for k in range(4):
        assert fold_train_ids(cols, k) == fold_train_ids(dev, k)


# ----------------------------------------------------------------------------- soft clip scores


def test_torch_gate_scores_match_numpy():
    torch = pytest.importorskip("torch")
    from head_exp.common import neg_gate_score, pos_gate_score, window_means

    rng = np.random.default_rng(2)
    lens = [12, 7, 20]
    T = max(lens)
    p = np.zeros((3, T))
    m = np.zeros((3, T))
    for i, n in enumerate(lens):
        p[i, :n] = rng.random(n)
        p[i, n:] = 0.99  # padding must be ignored
        m[i, :n] = 1
    for w in (1, 3, 5):
        pos = pos_gate_score(torch.tensor(p), torch.tensor(m), w).numpy()
        neg = neg_gate_score(torch.tensor(p), torch.tensor(m), w).numpy()
        for i, n in enumerate(lens):
            wm = window_means(p[i, :n], w)
            assert np.isclose(neg[i], wm.max())
            assert np.isclose(pos[i], np.minimum(wm[1:], wm[:-1]).max())


# ----------------------------------------------------------------------------- patched head parity


@pytest.mark.skipif(not STOCK_TFLITE.exists(), reason=f"stock model not found at {STOCK_TFLITE}")
@pytest.mark.parametrize("mode", ["fixed", "dynamic"])
def test_patched_head_tflite_bit_exact(mode, tmp_path):
    """A perturbed dense head patched into stock: LiteRT's uint8 output equals the PyTorch
    head on LiteRT's own tensor 66 on every inference; the graph passes verify_model."""
    torch = pytest.importorskip("torch")
    pytest.importorskip("ai_edge_litert")
    from eval.verify_model import verify_model
    from stock_qat.extract_features import Tensor66Extractor
    from stock_qat.qat_model import StockMixedNetQAT

    spec = extract_stock_spec()
    m = StockMixedNetQAT(spec, weight_scale_mode=mode)
    g = torch.Generator().manual_seed(3)
    with torch.no_grad():
        m.dense_weight.mul_(1 + 0.3 * torch.randn(m.dense_weight.shape, generator=g))
        m.dense_bias.add_(8.0)  # lift logits so the outputs span the uint8 range
    sd = {k: v for k, v in m.export_state_dict().items() if k.startswith("dense.")}
    out = tmp_path / "alexa.tflite"
    rep = patch_tflite(STOCK_TFLITE, out, sd, update_weight_scales=True, verify=True)
    assert not rep["identical_to_base"] and rep["delegation"]["n_partitions"] == 1
    (tmp_path / "alexa.json").write_text((STOCK_TFLITE.with_suffix(".json")).read_text())
    assert verify_model(out, tmp_path / "alexa.json", stock_path=STOCK_TFLITE).ok

    rng = np.random.default_rng(4)
    feats = rng.uniform(0, 26, size=(600, 40)).astype(np.float32)
    feats[200:260] += 4  # a louder burst
    seqs = [feats]
    ex_p, ex_s = Tensor66Extractor(out), Tensor66Extractor(STOCK_TFLITE)
    n_changed = 0
    for f in seqs:
        q66_p, u8_p = ex_p.run_features(f)
        q66_s, u8_s = ex_s.run_features(f)
        assert np.array_equal(q66_p, q66_s)  # backbone untouched
        with torch.no_grad():
            p = m.forward_head(torch.from_numpy(q66_p)[None], return_logits=False)[0]
        u8_t = torch.round(p * 255).to(torch.uint8).numpy()
        assert np.array_equal(u8_t, u8_p)  # 0/255 on every inference
        n_changed += int((u8_p != u8_s).sum())
    assert n_changed > 0  # the patch really changed the output
