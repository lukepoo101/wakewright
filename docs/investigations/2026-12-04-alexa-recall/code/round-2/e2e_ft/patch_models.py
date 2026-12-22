"""Patch trained end-to-end fold models into stock alexa.tflite in place and check them.

Run with torch + LiteRT + pandas. For each run directory
$R2_WORK/e2e_ft/runs/<exp>/<s<seed>|soup>/f<k>/ (state.npz + train_meta.json, copied from
the GPU machine):
1. StockMixedNetQAT(spec, "dynamic") loads the float weights; export_state_dict() gives the
   per-channel scales; flatbuf.patch_tflite(stock, f<k>/alexa.tflite, ..., verify=True)
   writes all 10 weight tensors, the 8 non-shared biases and their scales over stock's own
   bytes (same 45 ops, op versions, one XNNPACK partition; values read back exactly).
2. Parity: every fold-k dev clip at the three eval offsets is replayed through the patched
   file by the evaluation harness's LiteRT replay and by the PyTorch model on the same int8
   input; the uint8 outputs must match on every inference (0/255). The replay is not
   published: replay_clip_probs is a stub to fill in, or pass --no-parity.
3. eval.verify_model.verify_model must pass.
4. Fold isolation: training ids must be dev clips (holdout == False), none in fold k.
Writes f<k>/alexa.json (stock's manifest; calibration belongs to the evaluation harness) and
f<k>/fold_meta.json, and prints the out-of-fold model list (--oof k=path,...) for the harness.

Reads $R2_WORK/head_exp/dev_clips.csv, $R2_DATA/dataset.parquet (columns id, holdout, fold)
and $R2_DATA/clips/<id>.wav. R2_WORK defaults to work and R2_DATA to data.

  PYTHONPATH=round-2 python -m e2e_ft.patch_models work/e2e_ft/runs/E1_bal/s1
"""

from __future__ import annotations

import argparse
import hashlib
import json
import multiprocessing as mp
import os
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import numpy as np

from stock_qat.flatbuf import STOCK_TFLITE, extract_stock_spec, patch_tflite

WORK = Path(os.environ.get("R2_WORK", "work"))
DATA = Path(os.environ.get("R2_DATA", "data"))
STOCK_JSON = STOCK_TFLITE.with_suffix(".json")
DEV_CSV = WORK / "head_exp" / "dev_clips.csv"


def dev_table():
    import pandas as pd

    dev = pd.read_csv(DEV_CSV)
    ds = pd.read_parquet(DATA / "dataset.parquet", columns=["id", "holdout", "fold"]).set_index("id")
    assert not ds.loc[dev.id].holdout.any(), "holdout clip in dev_clips.csv"
    assert (ds.loc[dev.id].fold.to_numpy() == dev.fold.to_numpy()).all(), "dev_clips.csv folds differ from dataset"
    return dev, set(ds.index[ds.holdout])


def check_isolation(train_ids, k: int, dev, holdout_ids: set) -> None:
    from head_exp.common import assert_fold_isolated

    if set(train_ids) & holdout_ids:
        raise AssertionError("holdout clips in training ids")
    assert_fold_isolated(dev, k, train_ids)


def load_model(state_path: Path, spec):
    from stock_qat.qat_model import StockMixedNetQAT

    m = StockMixedNetQAT(spec, weight_scale_mode="dynamic").eval()
    z = np.load(state_path)
    m.load_numpy_state_dict({n: z[n] for n in z.files})
    return m


def clip_input(spec, pcm: np.ndarray) -> np.ndarray:
    """int8 model input [T, 40] with the clip streamed in 80 ms chunks through one frontend,
    so the PyTorch model sees what the LiteRT replay sees."""
    from pymicro_features import MicroFrontend

    from stock_qat.extract_features import CHUNK, features
    from stock_qat.int8_ref import quantize_features

    fe = MicroFrontend()
    feats = [features(pcm[c * CHUNK:(c + 1) * CHUNK], fe) for c in range(-(-len(pcm) // CHUNK))]
    f = np.concatenate(feats) if feats else np.zeros((0, 40), np.float32)
    return quantize_features(spec, f)


def replay_clip_probs(tflite: Path, pcm: np.ndarray) -> np.ndarray:
    """Stub: the investigation's evaluation harness supplied this replay; it is not published."""
    raise NotImplementedError(
        "supply a LiteRT replay that streams int16 PCM through `tflite` from a cold start in "
        "80 ms chunks and returns the per-inference probabilities (uint8 output / 255)")


_W: dict = {}


def _init(tflite: str, state: str) -> None:
    import torch

    torch.set_num_threads(1)
    spec = extract_stock_spec(STOCK_TFLITE)
    _W.update(spec=spec, tflite=Path(tflite), torch=load_model(Path(state), spec))


def _parity_job(args):
    import soundfile as sf
    import torch

    cid, offsets = args
    pcm, sr = sf.read(DATA / "clips" / f"{cid}.wav", dtype="int16")
    assert sr == 16000
    out = []
    for off in offsets:
        lite = np.rint(replay_clip_probs(_W["tflite"], pcm[off:]) * 255).astype(np.int64)
        q = clip_input(_W["spec"], pcm[off:])
        with torch.no_grad():
            p = _W["torch"](torch.from_numpy(q[None]), return_logits=False)[0]
        tor = torch.round(p * 255).long().numpy()
        out.append((len(lite), int((lite != tor).sum()) if len(lite) == len(tor) else len(lite),
                    int(np.abs(lite - tor).max()) if len(lite) == len(tor) and len(lite) else 0))
    return cid, out


def parity(tflite: Path, state: Path, ids: list[str], workers: int = 16) -> dict:
    from .common import OFFSETS_EVAL

    n = diffs = mx = 0
    with ProcessPoolExecutor(workers, mp_context=mp.get_context("spawn"), initializer=_init,
                             initargs=(str(tflite), str(state))) as ex:
        for _, res in ex.map(_parity_job, [(c, OFFSETS_EVAL) for c in ids], chunksize=2):
            for ni, di, mi in res:
                n, diffs, mx = n + ni, diffs + di, max(mx, mi)
    return {"clips": len(ids), "offsets": list(OFFSETS_EVAL), "inferences": n, "u8_diffs": diffs, "max_abs_diff": mx}


def patch_fold(fd: Path, dev, holdout_ids: set, spec, check_parity: bool = True, workers: int = 16) -> dict:
    from eval.verify_model import verify_model
    from head_exp.common import fold_eval_ids

    tm = json.loads((fd / "train_meta.json").read_text())
    all_folds = tm["excluded_fold"] is None  # deployment-style model trained on every dev fold
    k = None if all_folds else int(tm["excluded_fold"])
    if all_folds:
        if set(tm["train_ids"]) & holdout_ids or not set(tm["train_ids"]) <= set(dev.id):
            raise AssertionError("all-folds model trained on non-dev or holdout clips")
    else:
        check_isolation(tm["train_ids"], k, dev, holdout_ids)
    m = load_model(fd / "state.npz", spec)
    sd = m.export_state_dict()
    for n in m.zero_bias_layers:
        assert not sd[f"{n}.bias"].any(), f"{n}.bias not zero"
    rep = patch_tflite(STOCK_TFLITE, fd / "alexa.tflite", sd, update_weight_scales=True, verify=True)
    man = json.loads(STOCK_JSON.read_text())
    man["model"] = "alexa.tflite"
    (fd / "alexa.json").write_text(json.dumps(man, indent=2) + "\n")
    if all_folds:  # in-sample on every dev clip: parity only, never scored on dev
        ids = sorted(dev.id)[::4]
    else:
        ids = fold_eval_ids(dev, k)
        assert not set(ids) & set(tm["train_ids"])
    par = parity(fd / "alexa.tflite", fd / "state.npz", ids, workers) if check_parity else None
    vr = verify_model(fd / "alexa.tflite", fd / "alexa.json", stock_path=STOCK_TFLITE)
    meta = {
        "exp": tm["exp"], "seed": tm["seed"], "excluded_fold": k, "trained_on_folds": tm["trained_on_folds"],
        "score_with": ("single model, Role 3 / slider only (trained on every dev fold; dev recall is in-sample)"
                       if all_folds else f"--oof {k}=<this alexa.tflite> (dev clips of fold {k} only)"),
        "tflite_sha256": rep["sha256"], "stock_sha256": hashlib.sha256(STOCK_TFLITE.read_bytes()).hexdigest(),
        "nbytes": rep["nbytes"], "patched_layers": sorted({k_.split(".")[0] for k_ in sd}),
        "identical_to_stock": rep["identical_to_base"],
        "delegation": {k_: rep["delegation"][k_] for k_ in ("n_ops", "n_partitions", "non_delegated")},
        "n_train_clips": len(tm["train_ids"]), "train_ids_sha256": tm["train_ids_sha256"],
        "holdout_ids_in_training": 0, "fold_k_ids_in_training": 0,
        "soup_members": tm.get("soup_members"),
        "manifest": "stock alexa.json micro block unchanged (0.9 / 5); calibrate on Role 3",
        "config": tm["config"], "parity": par, "verify_model_ok": bool(vr.ok),
        "verify_model": vr.to_dict(),
    }
    (fd / "fold_meta.json").write_text(json.dumps(meta, indent=2) + "\n")
    if not vr.ok:
        raise RuntimeError(f"{fd}: verify_model failed: {vr.to_dict()}")
    if par and par["u8_diffs"]:
        raise RuntimeError(f"{fd}: parity failed: {par}")
    print(f"{fd}: sha {rep['sha256'][:12]} {rep['nbytes']} B, parity {par}, verify ok", flush=True)
    return meta


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("run_dirs", nargs="+", type=Path, help=".../runs/<exp>/<s<seed>|soup>")
    ap.add_argument("--folds", nargs="+", default=["0", "1", "2", "3"], help="fold numbers and/or 'all' (fall/)")
    ap.add_argument("--no-parity", action="store_true")
    ap.add_argument("--workers", type=int, default=16)
    a = ap.parse_args()
    dev, hold = dev_table()
    spec = extract_stock_spec(STOCK_TFLITE)
    for rd in a.run_dirs:
        for k in a.folds:
            patch_fold(rd / f"f{k}", dev, hold, spec, not a.no_parity, a.workers)
        folds = [k for k in a.folds if k != "all"]
        if folds:
            print("--oof " + ",".join(f"{k}={(rd / f'f{k}' / 'alexa.tflite').resolve()}" for k in folds))


if __name__ == "__main__":
    main()
