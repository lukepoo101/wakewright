"""Export the final model (trained on all four dev folds:
`train.py --holdout-fold -1 --out $TB_WORK/<name>/all`) as deployable candidates: one folder
per calibration under $TB_MODELS/<folder>/alexa.onnx.

    python final.py [--tau=3] <name> <folder_prefix> <fa_target> [<fa_target> ...]

Calibration. The exported model is z -> sigmoid(z / tau + b). The shift b is fixed per model by
a label-free rule, so held-out folds never set it: b makes the model's false accepts on the
10.7 h upstream openWakeWord validation stream equal `fa_target` per hour at cutoff 0.35.
Counting false accepts needs the device's detection gate, which the investigation's harness
ported from Kiosk Satellite's source and which is not published: `val_fa` is a stub to fill in.

Each export is checked by export.verify (onnxruntime loads it, shapes, no external data, matches
PyTorch) and additionally run in ONNX Runtime 1.15.1 (the version Kiosk Satellite bundles) by
the Python interpreter in $ORT115_PYTHON, a separate environment with onnxruntime==1.15.1 and
numpy, if it is set; the outputs on random and real windows must match the current runtime.

TB_WORK defaults to work, TB_MODELS to models and TB_DATA to data, relative to the working
directory.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np
import onnxruntime as ort

from export import export

WORK = Path(os.environ.get("TB_WORK", "work"))
MODELS = Path(os.environ.get("TB_MODELS", "models"))
DATA = Path(os.environ.get("TB_DATA", "data"))
ORT115 = Path(os.environ["ORT115_PYTHON"]) if os.environ.get("ORT115_PYTHON") else None


def val_fa(zv: np.ndarray, b: float, cutoff: float, tau: float = 1.0) -> float:
    """Stub: the investigation counted false accepts with its unpublished harness."""
    raise NotImplementedError(
        "supply val_fa(): false accepts per hour of sigmoid(zv / tau + b) on the validation "
        "stream (one logit per 80 ms chunk) at the cutoff, counted with your device's detection gate")


def calibrate(zv: np.ndarray, fa_target: float, cutoff: float = 0.35, tau: float = 1.0) -> float:
    """Largest shift b (most sensitive) with val FA/h <= fa_target at the cutoff. Bisection on b
    (FA/h is non-decreasing in b)."""
    lo, hi = -20.0, 20.0
    for _ in range(40):
        mid = (lo + hi) / 2
        if val_fa(zv, mid, cutoff, tau) <= fa_target:
            lo = mid
        else:
            hi = mid
    return lo

CHECK = """
import sys, numpy as np, onnxruntime as ort
s = ort.InferenceSession(sys.argv[1], providers=["CPUExecutionProvider"])
x = np.load(sys.argv[2])
print(ort.__version__)
np.save(sys.argv[3], np.array([s.run(None, {s.get_inputs()[0].name: w[None]})[0].item() for w in x]))
"""


def check_ort115(path: Path) -> dict:
    tmp = Path(tempfile.mkdtemp())
    if ORT115 is None or not ORT115.exists():
        return {"ort_1_15_1": "not checked (ORT115_PYTHON not set)"}
    rng = np.random.default_rng(0)
    ev = np.load(DATA / "feats" / "eval.npy")[:400].astype(np.float32)
    x = np.concatenate([rng.standard_normal((50, 16, 96)).astype(np.float32),
                        np.stack([ev[i : i + 16] for i in range(0, 384, 8)])])
    np.save(tmp / "x.npy", x)
    r = subprocess.run([str(ORT115), "-c", CHECK, str(path), str(tmp / "x.npy"), str(tmp / "y.npy")],
                       capture_output=True, text=True, check=True)
    s = ort.InferenceSession(str(path), providers=["CPUExecutionProvider"])
    ref = np.array([s.run(None, {"input": w[None]})[0].item() for w in x])
    got = np.load(tmp / "y.npy")
    err = float(np.abs(ref - got).max())
    assert err < 1e-5, err
    return {"ort_1_15_1": f"loads and runs (version {r.stdout.strip()}), max diff vs {ort.__version__} {err:.1e}"}


def main():
    args = sys.argv[1:]
    tau = 1.0
    for x in list(args):
        if x.startswith("--tau="):
            tau = float(x.split("=")[1])
            args.remove(x)
    name, prefix, *targets = args
    d = WORK / name / "all"
    zv = np.load(d / "val_logits.npy")
    out = {"onnx": {}, "shift": {}}
    for T in targets:
        b = 0.0 if T == "raw" else calibrate(zv, float(T), tau=tau)
        folder = MODELS / f"{prefix}_fa{T}"
        p = export(d / "model.pt", b, folder, meta={"fa_target": T, "trained_on": "dev folds 0-3",
                                                     "val_fa_h_at": {str(c): round(val_fa(zv, b, c, tau), 2) for c in (0.3, 0.35, 0.4)}}, tau=tau)
        info = json.loads((folder / "export.json").read_text())
        info.update(check_ort115(p))
        (folder / "export.json").write_text(json.dumps(info, indent=1))
        out["onnx"][T] = str(p)
        out["shift"][T] = b
        print(T, p, info["ort_1_15_1"], flush=True)
    (WORK / name / ("final.json" if tau == 1.0 else f"final_tau{tau}.json")).write_text(json.dumps(out, indent=1))


if __name__ == "__main__":
    main()
