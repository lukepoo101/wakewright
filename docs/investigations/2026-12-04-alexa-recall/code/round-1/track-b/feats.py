"""Embedding features for track B: openWakeWord embedding sequences of real and synthetic clips.

The investigation computed embeddings with its replay harness's openWakeWord frontend, which
was ported from Kiosk Satellite's source (CC BY-NC-ND 4.0) and is not published. `Embedder`
below is a stub to fill in: it must return the per-chunk embedding sequence E[n_chunks, 96],
one 96-value embedding per 1280-sample chunk from a cold start, and `warm`, the [16, 96]
embeddings that fill the classifier window before the first chunk. The classifier input at
chunk c is `windows(E, warm)[c] = concat(warm, E[:c+1])[-16:]`.

Sets written to $TB_DATA/feats/<name>.npy (E concatenated, float16) + <name>.parquet (one row
per sequence: source clip, fold, kind, label, start index, length, onset chunk for synthetic
clips). Inputs: $TB_DATA/dataset.parquet (id, wake_word, label, fold, holdout),
$TB_DATA/clips/<id>.wav (16 kHz mono int16), $TB_DATA/synth/<set>/*.wav (22.05 kHz TTS
"Alexa" clips) and $TB_DATA/rirs/mit_rirs/*.wav. TB_DATA defaults to data.

Fold hygiene: every augmented sequence takes its background/noise only from "no" clips of the
*same* dev fold as its source clip (synthetic clips are assigned a dev fold at random), so
dropping a fold drops all of its audio. Holdout clips are never read. Backgrounds come only
from the devices' own clips; RIRs are MIT IRs.

Usage: python feats.py eval        # real clips at the evaluation offset, no augmentation
       python feats.py real_aug    # augmented real yes/no clips, dev folds only
       python feats.py synth       # synthetic positives on device backgrounds
"""

from __future__ import annotations

import os
import sys
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import numpy as np
import pandas as pd
import soundfile as sf
from scipy.signal import fftconvolve, resample_poly

DATA = Path(os.environ.get("TB_DATA", "data"))
FEATS = DATA / "feats"
SYNTH = DATA / "synth"
RIRS = DATA / "rirs" / "mit_rirs"
SR = 16000
OWW_OFFSETS = [640]  # leading samples dropped: the clip end lands on the 1280-sample chunk grid


def load() -> pd.DataFrame:
    """The clip table, "Alexa" clips only."""
    df = pd.read_parquet(DATA / "dataset.parquet")
    return df[df.wake_word == "Alexa"]


class Embedder:
    """Stub for the unpublished openWakeWord frontend (see the module docstring)."""

    @property
    def warm(self) -> np.ndarray:
        raise NotImplementedError("supply the [16, 96] embeddings that fill the classifier window before the first chunk")

    def embed(self, pcm: np.ndarray) -> np.ndarray:
        raise NotImplementedError(
            "supply an openWakeWord embedder: int16 PCM -> float [n_chunks, 96], one embedding per "
            "1280-sample chunk, from a cold start")


def windows(E: np.ndarray, warm: np.ndarray) -> np.ndarray:
    """[n,96] embedding sequence -> [n,16,96] classifier inputs: window c is the last 16 of
    concat(warm, E[:c+1])."""
    full = np.concatenate([warm, E])
    idx = np.arange(len(E))[:, None] + np.arange(1, 17)[None, :]
    return full[idx]


# ---------------------------------------------------------------- audio helpers

def read_clip(cid: str) -> np.ndarray:
    x, sr = sf.read(DATA / "clips" / f"{cid}.wav", dtype="int16")
    assert sr == SR
    return x.astype(np.float32)


def rms(x):
    return float(np.sqrt(np.mean(np.square(x, dtype=np.float64)) + 1e-9))


def to_i16(x):
    return np.clip(np.round(x), -32768, 32767).astype(np.int16)


_rirs = None


def rir(rng):
    global _rirs
    if _rirs is None:
        _rirs = []
        for f in sorted(RIRS.glob("*.wav")):
            h, sr = sf.read(f, dtype="float32")
            if h.ndim > 1:
                h = h[:, 0]
            if sr != SR:
                h = resample_poly(h, SR, sr).astype(np.float32)
            h = h[np.argmax(np.abs(h)) :][: SR]  # direct path first, at most 1 s
            _rirs.append(h / np.sqrt(np.sum(h**2)))
    return _rirs[rng.integers(len(_rirs))]


def apply_rir(x, rng):
    y = fftconvolve(x, rir(rng))[: len(x)]
    return y * (rms(x) / max(rms(y), 1e-6))


class Bg:
    """Background audio: the devices' "no" clips of one dev fold (device-matched noise)."""

    def __init__(self, ids):
        self.clips = [read_clip(c) for c in ids]

    def take(self, n, rng):
        out = np.empty(0, np.float32)
        while len(out) < n:
            c = self.clips[rng.integers(len(self.clips))]
            a = rng.integers(0, max(1, len(c) - 1600))
            out = np.concatenate([out, c[a : a + n - len(out)]])
        return out


# ---------------------------------------------------------------- augmentation

def aug_real(x, bg: Bg, rng, positive: bool):
    """Real device clip -> augmented clip. Positives get a 0-1.2 s background tail so the word
    is not always at the end (fired clips stop at the detection)."""
    y = x.copy()
    if rng.random() < 0.5:  # drop up to 1 s from the start
        y = y[rng.integers(0, SR) :]
    floor = rms(x[: SR // 4]) if positive else rms(x)
    if positive:
        tail = bg.take(int(rng.uniform(0, 1.2) * SR), rng)
        y = np.concatenate([y, tail * (floor / max(rms(tail), 1e-3))])
    if rng.random() < 0.2:
        y = apply_rir(y, rng)
    if rng.random() < 0.5:  # extra household noise
        n = bg.take(len(y), rng)
        snr = rng.uniform(5, 25)
        y = y + n * (rms(y) / max(rms(n), 1e-3)) * 10 ** (-snr / 20)
    y = y * 10 ** (rng.uniform(-6, 6) / 20)
    return to_i16(y)


def aug_synth(w, bg: Bg, rng):
    """22.05 kHz TTS 'Alexa' -> 16 kHz word placed in 2-3.5 s of device background.
    Returns (pcm, onset sample, end sample)."""
    w = resample_poly(w, 320, 441).astype(np.float32)
    nz = np.flatnonzero(np.abs(w) > 0.02 * np.abs(w).max())
    w = w[nz[0] : nz[-1] + 1] if len(nz) else w
    if rng.random() < 0.5:
        w = apply_rir(w, rng)
    level = 10 ** (rng.uniform(-30, -12) / 20) * 32768  # speech RMS like the yes clips
    w = w * level / max(rms(w), 1e-6)
    total = int(rng.uniform(2.0, 3.5) * SR)
    tail = int(rng.uniform(0, 1.0) * SR)
    onset = max(0, total - tail - len(w))
    b = bg.take(total, rng)
    snr = rng.uniform(3, 25)
    b = b * (rms(w) / max(rms(b), 1e-3)) * 10 ** (-snr / 20)
    y = b.copy()
    y[onset : onset + len(w)] += w[: total - onset]
    y = y * 10 ** (rng.uniform(-3, 3) / 20)
    return to_i16(y), onset, onset + len(w)


# ---------------------------------------------------------------- jobs

_emb: Embedder | None = None
_bgs: dict[int, Bg] = {}


def _init(bg_ids: dict[int, list[str]]):
    global _emb, _bgs
    _emb = Embedder()
    _bgs = {k: Bg(v) for k, v in bg_ids.items()}


def _job_eval(cid):
    x = read_clip(cid).astype(np.int16)
    return [_emb.embed(x[off:]).astype(np.float16) for off in OWW_OFFSETS]


def _job_real(args):
    cid, fold, positive, n_aug, seed = args
    rng = np.random.default_rng(seed)
    x = read_clip(cid)
    out = []
    for _ in range(n_aug):
        y = aug_real(x, _bgs[fold], rng, positive)
        out.append(_emb.embed(y).astype(np.float16))
    return out


def _job_synth(args):
    path, fold, seed = args
    rng = np.random.default_rng(seed)
    w, sr = sf.read(path, dtype="float32")
    assert sr == 22050
    y, on, end = aug_synth(w, _bgs[fold], rng)
    return _emb.embed(y).astype(np.float16), on // 1280, end // 1280


def bg_ids(df):
    dev = df[(~df.holdout) & (df.label == "no")]
    return {k: g.id.tolist() for k, g in dev.groupby("fold")}


def save(name, seqs, meta: pd.DataFrame):
    FEATS.mkdir(parents=True, exist_ok=True)
    lens = np.array([len(s) for s in seqs])
    meta = meta.copy()
    meta["start"] = np.concatenate([[0], np.cumsum(lens)[:-1]])
    meta["len"] = lens
    np.save(FEATS / f"{name}.npy", np.concatenate(seqs).astype(np.float16))
    meta.to_parquet(FEATS / f"{name}.parquet")
    print(name, len(meta), "sequences", int(lens.sum()), "embeddings", flush=True)


def main():
    what = sys.argv[1]
    df = load()
    df = df[df.label.notna()].reset_index(drop=True)
    bgi = bg_ids(df)
    with ProcessPoolExecutor(30, initializer=_init, initargs=(bgi if what != "eval" else {},)) as ex:
        if what == "eval":
            ids = df.id.tolist()
            res = list(ex.map(_job_eval, ids, chunksize=4))
            seqs, rows = [], []
            for cid, per in zip(ids, res):
                for j, e in enumerate(per):
                    seqs.append(e)
                    rows.append((cid, j))
            save("eval", seqs, pd.DataFrame(rows, columns=["id", "offset_idx"]))
            np.save(FEATS / "warm.npy", Embedder().warm)
        elif what == "real_aug":
            dev = df[~df.holdout]
            n_yes, n_no = int(sys.argv[2]) if len(sys.argv) > 2 else 60, int(sys.argv[3]) if len(sys.argv) > 3 else 12
            jobs = [(r.id, int(r.fold), r.label == "yes", n_yes if r.label == "yes" else n_no, 1000 + i)
                    for i, r in enumerate(dev.itertuples())]
            res = list(ex.map(_job_real, jobs, chunksize=1))
            seqs, rows = [], []
            for (cid, fold, pos, _, _), per in zip(jobs, res):
                for k, e in enumerate(per):
                    seqs.append(e)
                    rows.append((cid, fold, "real", "yes" if pos else "no", k))
            save("real_aug", seqs, pd.DataFrame(rows, columns=["id", "fold", "kind", "label", "aug"]))
        elif what == "synth":
            files = sorted(str(p) for p in SYNTH.glob("*/*.wav"))
            rng = np.random.default_rng(7)
            folds = rng.integers(0, 4, len(files))
            jobs = [(f, int(k), 5000 + i) for i, (f, k) in enumerate(zip(files, folds))]
            res = list(ex.map(_job_synth, jobs, chunksize=16))
            seqs = [r[0] for r in res]
            meta = pd.DataFrame({"id": [Path(f).parent.name + "/" + Path(f).stem for f in files],
                                 "fold": folds, "kind": "synth", "label": "yes",
                                 "onset": [r[1] for r in res], "end": [r[2] for r in res]})
            save("synth", seqs, meta)


if __name__ == "__main__":
    main()
