"""Augmented copies of the real dev "Alexa" clips -> microWakeWord frontend features.

Needs pymicro_features, scipy, soundfile and pandas (no torch).
Input: $R2_PC_ROOT/clips/<id>.wav and $R2_PC_ROOT/dev_clips.csv (dev clips only; holdout ==
False is asserted before the clips are copied there). Every copy keeps its clip id, so the trainer can
apply the fold filter (a fold-k model only sees copies of clips with fold != k).

Each copy draws, independently:
- stride phase: drop 0-479 leading samples (the 3-frame inference phase is unknown);
- gain -12..+12 dB, hard-clipped to int16 (loud clips nearly saturate conv1 already);
- AudioSet background (Role 1, $R2_PC_DATA/bg/audioset_16k) at 0-20 dB SNR (p 0.6);
- Office-style 3.4 kHz low-pass (4th-order Butterworth, p 0.25);
- Bedroom-style 1-3 zeroed gaps of 20-150 ms (p 0.25);
- priming lead-in: 0.3-2.0 s of AudioSet at the clip's level -10..-30 dB prepended (p 0.5),
  so the stream state is warm when the clip starts.
The frontend runs once over the whole (lead-in + clip) audio, from a cold start; the lead-in
frames are kept (they are negative audio for both labels) and their count is stored.

Output: $R2_PC_ROOT/work/aug_real.pkl {"ids", "copy", "lead_frames", "u16": [uint16 [T, 40]], "aug"}
(features in the uint16 encoding of the kahrendt sets: float = u16 * 0.0390625).

  python -m head_exp.pc_aug_real --copies 8 --workers 20

R2_PC_ROOT defaults to the working directory and R2_PC_DATA to data.
"""

from __future__ import annotations

import argparse
import os
import pickle
import random
from multiprocessing import get_context
from pathlib import Path

import numpy as np

ROOT = Path(os.environ.get("R2_PC_ROOT", "."))
BG_DIR = Path(os.environ.get("R2_PC_DATA", "data")) / "bg" / "audioset_16k"
SCALE = 0.0390625
SR = 16000

_BG: list[str] = []


def frontend(pcm: np.ndarray) -> np.ndarray:
    """int16 PCM -> uint16 [T, 40], streaming in 160-sample steps (as stock_qat.extract_features.features)."""
    from pymicro_features import MicroFrontend

    fe = MicroFrontend()
    b = np.asarray(pcm, np.int16).tobytes()
    out, i = [], 0
    while i + 320 <= len(b):
        o = fe.process_samples(b[i : i + 320])
        i += o.samples_read * 2
        if o.features:
            out.append(o.features)
        if o.samples_read == 0:
            break
    f = np.asarray(out, np.float32).reshape(-1, 40)
    u = np.rint(f / np.float32(SCALE))
    assert np.array_equal(u * np.float32(SCALE), f), "frontend output is not a multiple of 0.0390625"
    return u.astype(np.uint16)


def _rms(x: np.ndarray) -> float:
    return float(np.sqrt(np.mean(np.square(x.astype(np.float64)))) + 1e-9)


def _bg(rng: np.random.Generator, n: int) -> np.ndarray:
    import soundfile as sf

    for _ in range(10):
        x, sr = sf.read(_BG[rng.integers(len(_BG))], dtype="float32", always_2d=True)
        x = x[:, 0]
        if sr == SR and len(x) > 1600 and _rms(x) > 1e-4:
            break
    reps = -(-n // len(x)) + 1
    x = np.tile(x, reps)
    s = rng.integers(0, len(x) - n + 1)
    return x[s : s + n]


def augment(pcm: np.ndarray, rng: np.random.Generator) -> tuple[np.ndarray, int, dict]:
    """int16 clip -> (augmented int16 audio, lead-in samples, description)."""
    from scipy.signal import butter, sosfilt

    x = pcm.astype(np.float32) / 32768.0
    desc = {}
    off = int(rng.integers(0, 480))
    x = x[off:]
    desc["offset"] = off
    if rng.random() < 0.6:
        snr = rng.uniform(0, 20)
        b = _bg(rng, len(x))
        x = x + b * (_rms(x) / _rms(b)) * 10 ** (-snr / 20)
        desc["snr_db"] = round(snr, 1)
    if rng.random() < 0.25:
        sos = butter(4, 3400, "low", fs=SR, output="sos")
        x = sosfilt(sos, x).astype(np.float32)
        desc["lowpass"] = 3400
    if rng.random() < 0.25:
        gaps = []
        for _ in range(int(rng.integers(1, 4))):
            g = int(rng.uniform(0.02, 0.15) * SR)
            s = int(rng.integers(0, max(1, len(x) - g)))
            x[s : s + g] = 0.0
            gaps.append((s, g))
        desc["gaps"] = gaps
    gain = rng.uniform(-12, 12)
    x = x * 10 ** (gain / 20)
    desc["gain_db"] = round(gain, 1)
    lead = 0
    if rng.random() < 0.5:
        lead = int(rng.uniform(0.3, 2.0) * SR)
        b = _bg(rng, lead)
        lvl = rng.uniform(-30, -10)
        b = b * (_rms(x) / _rms(b)) * 10 ** (lvl / 20)
        x = np.concatenate([b, x])
        desc["lead_s"] = round(lead / SR, 2)
    y = np.clip(np.rint(x * 32768.0), -32768, 32767).astype(np.int16)
    desc["clipped"] = int((np.abs(y.astype(np.int32)) >= 32767).sum())
    return y, lead, desc


def _init() -> None:
    global _BG
    _BG = sorted(str(p) for p in BG_DIR.glob("*.wav"))


def _job(args):
    import soundfile as sf

    cid, copies, seed = args
    pcm, sr = sf.read(ROOT / "clips" / f"{cid}.wav", dtype="int16")
    assert sr == SR
    rng = np.random.default_rng(seed)
    out = []
    for c in range(copies):
        y, lead, desc = augment(pcm, rng)
        u = frontend(y)
        out.append((cid, c, len(frontend(y[:lead])) if lead else 0, u, desc))
    return out


def main() -> None:
    import pandas as pd

    ap = argparse.ArgumentParser()
    ap.add_argument("--copies", type=int, default=8)
    ap.add_argument("--workers", type=int, default=20)
    ap.add_argument("--seed", type=int, default=20261206)
    a = ap.parse_args()
    dev = pd.read_csv(ROOT / "dev_clips.csv")
    ids = sorted(dev.id)
    jobs = [(cid, a.copies, a.seed + i) for i, cid in enumerate(ids)]
    random.seed(a.seed)
    res = {"ids": [], "copy": [], "lead_frames": [], "u16": [], "aug": []}
    with get_context("spawn").Pool(a.workers, initializer=_init) as pool:
        for out in pool.imap(_job, jobs, chunksize=4):
            for cid, c, lf, u, d in out:
                res["ids"].append(cid)
                res["copy"].append(c)
                res["lead_frames"].append(lf)
                res["u16"].append(u)
                res["aug"].append(d)
    dst = ROOT / "work" / "aug_real.pkl"
    dst.parent.mkdir(parents=True, exist_ok=True)
    with open(dst, "wb") as fh:
        pickle.dump(res, fh)
    print(f"{len(ids)} clips x {a.copies} copies -> {dst} ({sum(len(u) for u in res['u16'])} frames)")


if __name__ == "__main__":
    main()
