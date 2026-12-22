"""Shared helpers for the Inc 2 head experiments: fold isolation and the soft clip scores
used as training targets.

Needs numpy (+ torch for the torch helpers), so it runs on the GPU machine too.
"""

from __future__ import annotations

from collections.abc import Iterable

import numpy as np

FOLDS = (0, 1, 2, 3)
TRAIN_LABELS = ("yes", "no")


def load_dev_csv(path) -> dict:
    """dev_clips.csv -> {column: numpy array} (no pandas needed)."""
    import csv

    with open(path, newline="") as fh:
        rows = list(csv.DictReader(fh))
    cols = {k: np.asarray([r[k] for r in rows]) for k in rows[0]}
    cols["fold"] = cols["fold"].astype(int)
    for b in ("was_uncertain", "is_playback", "zero_gaps"):
        if b in cols:
            cols[b] = cols[b] == "True"
    return cols


def _col(dev, name: str) -> np.ndarray:
    return np.asarray(dev[name])


def dev_frame_ok(dev) -> None:
    """The dev clip table (dict of columns or DataFrame) must hold only dev clips with a
    fold in 0..3 and a yes/no label."""
    ids, fold, label = _col(dev, "id"), _col(dev, "fold"), _col(dev, "label")
    try:
        hold = _col(dev, "holdout")
    except (KeyError, IndexError):
        hold = None
    if hold is not None:
        assert not hold.astype(bool).any(), "holdout clips in the dev table"
    assert np.isin(fold, FOLDS).all(), "dev clip without a fold 0..3"
    assert np.isin(label, TRAIN_LABELS).all(), "dev clip without a yes/no label"
    assert len(set(ids.tolist())) == len(ids), "duplicate clip ids"


def fold_train_ids(dev, k: int, label: str | None = None) -> list[str]:
    """Clip ids a fold-k model may train on: fold != k (optionally one label)."""
    assert k in FOLDS
    dev_frame_ok(dev)
    m = _col(dev, "fold") != k
    if label is not None:
        m &= _col(dev, "label") == label
    return sorted(_col(dev, "id")[m].tolist())


def fold_eval_ids(dev, k: int) -> list[str]:
    assert k in FOLDS
    return sorted(_col(dev, "id")[_col(dev, "fold") == k].tolist())


def assert_fold_isolated(dev, k: int, used_ids: Iterable[str]) -> None:
    """Raise if any clip used for fold-k training is in fold k or is not a dev clip."""
    used = set(used_ids)
    fold_of = dict(zip(_col(dev, "id").tolist(), _col(dev, "fold").tolist()))
    unknown = used - set(fold_of)
    if unknown:
        raise AssertionError(f"{len(unknown)} training clip ids are not dev clips, e.g. {sorted(unknown)[:3]}")
    bad = sorted(c for c in used if fold_of[c] == k)
    if bad:
        raise AssertionError(f"{len(bad)} fold-{k} clips in fold-{k} training data, e.g. {bad[:3]}")


def real_rows_for_fold(real_ids, real_aug, dev, k: int, use_aug: bool) -> dict:
    """Rows of the real-sequence table (clean replays + augmented copies, one clip id per row)
    a fold-k model may train on, per label; asserts fold isolation."""
    real_ids = list(real_ids)
    real_aug = np.asarray(real_aug, bool)
    out, used = {}, set()
    for lab in TRAIN_LABELS:
        ok = set(fold_train_ids(dev, k, lab))
        rows = [i for i, c in enumerate(real_ids) if c in ok and (use_aug or not real_aug[i])]
        out[lab] = np.asarray(rows, np.int64)
        used |= {real_ids[i] for i in rows}
    assert_fold_isolated(dev, k, used)
    out["used_ids"] = sorted(used)
    return out


# ----------------------------------------------------------------------------- numpy


def window_means(p: np.ndarray, w: int) -> np.ndarray:
    """Sliding means of p over w consecutive outputs."""
    if len(p) < w:
        return np.zeros(0)
    c = np.cumsum(np.concatenate([[0.0], np.asarray(p, np.float64)]))
    return (c[w:] - c[:-w]) / w


# ----------------------------------------------------------------------------- torch


def masked_window_means(p, mask, w: int):
    """p, mask: [B, T] -> (window means [B, T-w+1], valid [B, T-w+1]); a window is valid
    when all of its w inferences are real (not padding)."""
    import torch.nn.functional as F

    pm = (p * mask).unsqueeze(1)
    k = p.new_ones(1, 1, w) / w
    m = F.conv1d(pm, k).squeeze(1)
    v = F.conv1d(mask.unsqueeze(1).to(p.dtype), k * w).squeeze(1) > w - 0.5
    return m * v, v


def pos_gate_score(p, mask, w: int):
    """Soft clip score for positives: max_t min(m_t, m_t+1) (the 2-mean confirmation)."""
    m, v = masked_window_means(p, mask, w)
    two = torch_min(m[:, 1:], m[:, :-1]) * (v[:, 1:] & v[:, :-1])
    return two.amax(1)


def neg_gate_score(p, mask, w: int):
    """Soft clip score for negatives: max_t m_t (an upper bound on what the gate can fire at)."""
    m, _ = masked_window_means(p, mask, w)
    return m.amax(1)


def torch_min(a, b):
    import torch

    return torch.minimum(a, b)
