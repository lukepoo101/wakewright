"""Patch trained fold heads into stock alexa.tflite in place and check them (LiteRT, pandas).

For each experiment and fold k ($R2_WORK/head_exp/<exp>/f<k>/head.npz, from train_head.py, with
its eval.pkl, config.json and dev_clips.csv copied alongside):
1. flatbuf.patch_tflite(stock, f<k>/alexa.tflite, dense weight/bias/scale, verify=True): same
   45 ops, op versions and single XNNPACK partition as stock; values read back exactly.
2. Parity: LiteRT replays every fold-k dev clip (3 eval offsets) through the patched file
   (stock_qat.extract_features); tensor 66 must equal stock's cache and the uint8 output must
   equal the trainer's PyTorch head outputs (eval.pkl) on every inference.
3. eval.verify_model.verify_model(f<k>/alexa.tflite, f<k>/alexa.json) must pass.
Writes f<k>/alexa.json (stock's manifest, unchanged: calibration belongs to the Role-3 harness)
and f<k>/fold_meta.json (excluded_fold, trained folds, config, hashes, parity, verify result).

  PYTHONPATH=round-2 python -m head_exp.patch_heads H0_linear_mild ...
R2_WORK defaults to work, relative to the working directory.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import pickle
import tempfile
from pathlib import Path

import numpy as np
from stock_qat.flatbuf import STOCK_TFLITE, patch_tflite

WORK = Path(os.environ.get("R2_WORK", "work"))
STOCK_JSON = STOCK_TFLITE.with_suffix(".json")


def fold_ids(k: int) -> list[str]:
    import pandas as pd

    from .common import fold_eval_ids

    dev = pd.read_csv(WORK / "head_exp" / "dev_clips.csv")
    return fold_eval_ids(dev, k)


def parity(tflite: Path, ids: list[str], expected_u8: dict, workers: int = 16) -> dict:
    """LiteRT replay of `ids` through `tflite` vs the stock tensor-66 cache and expected_u8."""
    from stock_qat.extract_features import build

    with open(WORK / "feat66" / "stock.pkl", "rb") as fh:
        stock = pickle.load(fh)
    with tempfile.TemporaryDirectory() as td:
        res = build(tflite, "parity", stock["offsets"], ids=ids, workers=workers, out=Path(td) / "p.pkl")
    n = d66 = du8 = 0
    for c in ids:
        for j in range(len(stock["offsets"])):
            a, b = res["q66"][c][j], stock["q66"][c][j]
            d66 += int(a.shape != b.shape or (a != b).sum())
            u, e = res["u8"][c][j], expected_u8[c][j]
            du8 += int(u.shape != e.shape or (u != e).sum())
            n += len(u)
    return {"clips": len(ids), "inferences": n, "q66_diffs_vs_stock": d66, "u8_diffs_vs_torch": du8}


def patch_exp(exp: str, folds=(0, 1, 2, 3), check_parity: bool = True) -> list[dict]:
    from eval.verify_model import verify_model

    d = WORK / "head_exp" / exp
    with open(d / "eval.pkl", "rb") as fh:
        ev = pickle.load(fh)
    cfg = json.loads((d / "config.json").read_text())
    out = []
    for k in folds:
        fd = d / f"f{k}"
        z = np.load(fd / "head.npz")
        sd = {n: z[n] for n in ("dense.weight", "dense.bias", "dense.weight_scale")}
        rep = patch_tflite(STOCK_TFLITE, fd / "alexa.tflite", sd, update_weight_scales=True, verify=True)
        man = json.loads(STOCK_JSON.read_text())
        man["model"] = "alexa.tflite"
        (fd / "alexa.json").write_text(json.dumps(man, indent=2) + "\n")
        ids = sorted(ev["folds"][k]["dev_u8"])
        assert ids == fold_ids(k), "eval ids are not exactly fold k"
        train_ids = ev["folds"][k]["train_ids"]
        assert not set(train_ids) & set(ids), "fold leak"
        par = parity(fd / "alexa.tflite", ids, ev["folds"][k]["dev_u8"]) if check_parity else None
        vr = verify_model(fd / "alexa.tflite", fd / "alexa.json", stock_path=STOCK_TFLITE)
        meta = {
            "exp": exp, "excluded_fold": k, "trained_on_folds": [f for f in (0, 1, 2, 3) if f != k],
            "score_with": f"--oof {k}=<this alexa.tflite> (dev clips of fold {k} only)",
            "tflite_sha256": rep["sha256"], "stock_sha256": hashlib.sha256(STOCK_TFLITE.read_bytes()).hexdigest(),
            "patched_layers": ["dense"], "identical_to_stock": rep["identical_to_base"],
            "delegation": {k_: rep["delegation"][k_] for k_ in ("n_ops", "n_partitions", "non_delegated")},
            "n_train_clips": len(train_ids),
            "train_ids_sha256": hashlib.sha256("\n".join(sorted(train_ids)).encode()).hexdigest(),
            "manifest": "stock alexa.json micro block unchanged (0.9 / 5); calibrate on Role 3",
            "config": cfg, "parity": par, "verify_model_ok": bool(vr.ok),
        }
        (fd / "fold_meta.json").write_text(json.dumps(meta, indent=2) + "\n")
        if not vr.ok:
            raise RuntimeError(f"{exp} f{k}: verify_model failed: {vr.to_dict()}")
        if par and (par["q66_diffs_vs_stock"] or par["u8_diffs_vs_torch"]):
            raise RuntimeError(f"{exp} f{k}: parity failed: {par}")
        print(f"{exp} f{k}: {fd / 'alexa.tflite'} sha {rep['sha256'][:12]} parity {par} verify ok", flush=True)
        out.append(meta)
    return out


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("exps", nargs="+")
    ap.add_argument("--no-parity", action="store_true")
    a = ap.parse_args()
    for e in a.exps:
        patch_exp(e, check_parity=not a.no_parity)


if __name__ == "__main__":
    main()
