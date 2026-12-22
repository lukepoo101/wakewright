"""Within-fold weight-space model soup (numpy only).

For each fold k, averages the float32 state dicts (state.npz) of S seeds of the SAME recipe
trained for the SAME excluded fold, and writes runs/<exp>/soup/f<k>/state.npz plus a
train_meta.json recording the members. Folds are never mixed: every member must have
excluded_fold == k and the same training clip ids (same sha256), so the soup is still an
out-of-fold model for fold k. Patch and verify it like any fold model (patch_models.py).

  python -m e2e_ft.soup <runs dir>/<exp> --seeds 1 2 3 [--folds 0 1 2 3 all] [--name soup]
(`all` = the fall/ models trained on every dev fold, for the Role-3 / slider check only.)
  python -m e2e_ft.soup <runs dir>/<exp> --temper soup --tau 1.5 [--folds 0 1 2 3 all]
(post-hoc dense temperature: writes <exp>/soup_tau1.5/f*; seeds are untouched)
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np


def soup_states(states: list[dict]) -> dict:
    keys = set(states[0])
    for s in states[1:]:
        if set(s) != keys:
            raise ValueError("members have different tensors")
    out = {}
    for k in sorted(keys):
        a = np.stack([np.asarray(s[k], np.float64) for s in states])
        out[k] = a.mean(0).astype(np.float32)
    return out


def build_fold_soup(member_dirs: list[Path], out_dir: Path, k: int | None) -> dict:
    """k None: members trained on every dev fold (fall/)."""
    metas = [json.loads((d / "train_meta.json").read_text()) for d in member_dirs]
    for d, m in zip(member_dirs, metas):
        if m["excluded_fold"] != k:
            raise ValueError(f"{d}: excluded_fold {m['excluded_fold']} != {k}; never soup across folds")
    shas = {m["train_ids_sha256"] for m in metas}
    if len(shas) != 1:
        raise ValueError(f"fold {k}: members trained on different clips {shas}")
    states = []
    for d in member_dirs:
        z = np.load(d / "state.npz")
        states.append({n: z[n] for n in z.files})
    soup = soup_states(states)
    out_dir.mkdir(parents=True, exist_ok=True)
    np.savez(out_dir / "state.npz", **soup)
    meta = {k_: metas[0][k_] for k_ in ("exp", "excluded_fold", "trained_on_folds", "n_train_clips", "train_ids",
                                        "train_ids_sha256", "config")}
    meta.update(soup_members=[str(d) for d in member_dirs], soup_seeds=[m["seed"] for m in metas], seed="soup")
    (out_dir / "train_meta.json").write_text(json.dumps(meta, indent=1))
    return meta


def temper_dir(src: Path, dst: Path, tau: float) -> dict:
    """Post-hoc dense temperature: dense.weight and dense.bias divided by tau (logits / tau,
    zero retraining). Everything else, and the training metadata, is copied unchanged."""
    z = np.load(src / "state.npz")
    st = {n: z[n] for n in z.files}
    st["dense.weight"] = (st["dense.weight"].astype(np.float64) / tau).astype(np.float32)
    st["dense.bias"] = (st["dense.bias"].astype(np.float64) / tau).astype(np.float32)
    dst.mkdir(parents=True, exist_ok=True)
    np.savez(dst / "state.npz", **st)
    meta = json.loads((src / "train_meta.json").read_text())
    meta["dense_temperature"] = tau
    meta["tempered_from"] = str(src)
    (dst / "train_meta.json").write_text(json.dumps(meta, indent=1))
    return meta


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("exp_dir", type=Path)
    ap.add_argument("--seeds", type=int, nargs="+", help="seeds to soup (not needed with --temper)")
    ap.add_argument("--folds", nargs="+", default=["0", "1", "2", "3"], help="fold numbers and/or 'all'")
    ap.add_argument("--name", default="soup")
    ap.add_argument("--temper", help="instead of souping: copy <exp_dir>/<TEMPER>/f* with dense / --tau")
    ap.add_argument("--tau", type=float, default=1.0)
    a = ap.parse_args()
    if a.temper:
        for f in a.folds:
            dst = a.exp_dir / f"{a.temper}_tau{a.tau:g}" / f"f{f}"
            temper_dir(a.exp_dir / a.temper / f"f{f}", dst, a.tau)
            print(f"f{f}: {a.temper} dense / {a.tau:g} -> {dst}")
        return
    if not a.seeds:
        ap.error("--seeds is required unless --temper is given")
    for f in a.folds:
        k = None if f == "all" else int(f)
        members = [a.exp_dir / f"s{s}" / f"f{f}" for s in a.seeds]
        build_fold_soup(members, a.exp_dir / a.name / f"f{f}", k)
        print(f"f{f}: soup of {[str(m) for m in members]} -> {a.exp_dir / a.name / f'f{f}'}")


if __name__ == "__main__":
    main()
