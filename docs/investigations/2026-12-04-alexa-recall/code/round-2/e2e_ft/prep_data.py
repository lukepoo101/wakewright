"""Training data for end-to-end fine-tuning of stock alexa.tflite.

Everything is stored as the model's int8 input ([T, 40], what StockMixedNetQAT and LiteRT
consume), under $R2_PC_ROOT/work/e2e_ft/data (paths: see common.py).

`real` (pymicro_features, scipy, soundfile; no torch):
  Every dev "Alexa" clip ($R2_PC_ROOT/dev_clips.csv; holdout == False is asserted before the
  clips are copied), whole clip, no peak cropping:
  - clean: features at the three evaluation offsets (640/800/960 samples), streamed in
    80 ms chunks through one frontend;
  - `--copies` tablet-domain augmented copies, each drawing independently:
    stride phase 0-479 samples; start trim 0-0.2 s (p 0.5; clips end at the tablet's
    detection, so the end is never trimmed); MIT RIR (p 0.4); AudioSet background at
    -2..+20 dB SNR (p 0.7, kiosk playback / room noise); Office 3.4 kHz low-pass (p 0.25);
    Kitchen gain + soft/hard int16 clipping (p 0.25; otherwise -10..+6 dB gain);
    Bedroom 1-3 exact-zero gaps of 20-150 ms (p 0.15); priming lead-in of 0.5-1.5 s of
    AudioSet or quiet noise (p 0.7). The frontend runs over lead-in + clip, so its noise
    estimate is warm; the lead-in frames are kept (warm model state) or dropped (warm
    frontend, cold model) with p 0.5 each.
  Each row keeps its clip id; the trainer applies the fold filter.

`pools` (torch, mmap_ninja, GPU):
  - synth_pos: --synth-pos-n whole 308-frame synthetic positives (training split);
  - per Role-1 source (speech, dinner_party, no_speech, synth_neg): random 180-frame windows
    and stock-mined windows (the entries where stock's full-context peak logit is highest,
    window placed so the peak lands in the last 12 outputs), with stock's logits on each
    window [N, 60] for the asymmetric distillation. Training entries only (entry % 10 != 0);
  - held-out check windows (entry % 10 == 0; mined + random) per source, never trained on;
  - dinner_party_eval sessions (diagnostic stream, never trained on).

`mine_hard_negatives(model, ...)` re-mines with a trained model (Stage 2).

  PYTHONPATH=round-2 python -m e2e_ft.prep_data real --copies 24
  PYTHONPATH=round-2 python -m e2e_ft.prep_data pools
  PYTHONPATH=round-2 python -m e2e_ft.prep_data lp_table
"""

from __future__ import annotations

import argparse
import glob
import json
import pickle
import time
from multiprocessing import get_context
from pathlib import Path

import numpy as np

from .common import (
    CHUNK, DPE, E2E_DIR, FULL_CONTEXT, L_WIN, N_OUT, N_VALID, OFFSETS_EVAL, PC_DATA, PC_ROOT, ROLE1_SOURCES, SR,
    SYNTH_POS, check_source, is_train_entry, quantize_u16,
)

DATA_DIR = E2E_DIR / "data"
BG_DIR = PC_DATA / "bg" / "audioset_16k"
RIR_DIR = PC_DATA / "dl" / "mit_rirs"


def load_spec_io():
    from stock_qat.flatbuf import StockSpec

    s = StockSpec.load(PC_ROOT / "stock_spec.npz")
    return float(s.input_scale), int(s.input_zp)


# ============================================================================ real clips (no torch)

_BG: list[str] = []
_RIR: list[str] = []
_IO: tuple = ()


def frontend_u16(pcm: np.ndarray, chunked: bool = True) -> np.ndarray:
    """int16 PCM -> uint16 [T, 40]; one frontend fed 80 ms chunks (or the whole clip)."""
    from pymicro_features import MicroFrontend

    fe = MicroFrontend()
    out = []
    step = CHUNK if chunked else max(len(pcm), 1)
    for c in range(0, len(pcm), step):
        b = np.asarray(pcm[c:c + step], np.int16).tobytes()
        i = 0
        while i + 320 <= len(b):
            o = fe.process_samples(b[i:i + 320])
            i += o.samples_read * 2
            if o.features:
                out.append(o.features)
            if o.samples_read == 0:
                break
    f = np.asarray(out, np.float32).reshape(-1, 40)
    u = np.rint(f / np.float32(0.0390625))
    assert np.array_equal(u * np.float32(0.0390625), f), "frontend output is not a multiple of 0.0390625"
    return u.astype(np.uint16)


def _rms(x: np.ndarray) -> float:
    return float(np.sqrt(np.mean(np.square(x.astype(np.float64)))) + 1e-9)


def _bg(rng: np.random.Generator, n: int) -> np.ndarray:
    """n samples of AudioSet background; never empty or silent (falls back to pink-ish noise)."""
    import soundfile as sf

    for _ in range(10):
        if not _BG:
            break
        try:
            x, sr = sf.read(_BG[rng.integers(len(_BG))], dtype="float32", always_2d=True)
        except Exception:  # noqa: BLE001 - unreadable file: draw another
            continue
        x = x[:, 0]
        if sr == SR and len(x) > 1600 and _rms(x) > 1e-4:
            reps = -(-n // len(x)) + 1
            x = np.tile(x, reps)
            s = rng.integers(0, len(x) - n + 1)
            return x[s:s + n]
    w = rng.standard_normal(n + 1).astype(np.float32)
    return (np.cumsum(w)[1:] * 0.02 + w[1:]).astype(np.float32)


def _rir(rng: np.random.Generator) -> np.ndarray | None:
    import soundfile as sf

    for _ in range(5):
        if not _RIR:
            return None
        try:
            h, sr = sf.read(_RIR[rng.integers(len(_RIR))], dtype="float32", always_2d=True)
        except Exception:  # noqa: BLE001
            continue
        h = h[:, 0]
        if sr != SR or len(h) < 16 or np.abs(h).max() <= 0:
            continue
        h = h[int(np.abs(h).argmax()):][: SR]  # direct path first, at most 1 s
        return h / np.abs(h).max()
    return None


def augment(pcm: np.ndarray, rng: np.random.Generator) -> tuple[np.ndarray, int, bool, dict]:
    """int16 clip -> (int16 audio with lead-in, lead-in samples, keep lead frames, description)."""
    from scipy.signal import butter, fftconvolve, sosfilt

    x = pcm.astype(np.float32) / 32768.0
    d: dict = {}
    off = int(rng.integers(0, 480))
    if rng.random() < 0.5:
        off += int(rng.integers(0, int(0.2 * SR)))
    off = min(off, max(0, len(x) - SR))  # keep at least 1 s
    x = x[off:]
    d["start_trim"] = off
    level = _rms(x)
    if rng.random() < 0.4:
        h = _rir(rng)
        if h is not None:
            x = fftconvolve(x, h)[: len(x)].astype(np.float32)
            x *= level / _rms(x)
            d["rir"] = True
    if rng.random() < 0.7:
        snr = float(rng.uniform(-2, 20))
        b = _bg(rng, len(x))
        x = x + b * (_rms(x) / _rms(b)) * 10 ** (-snr / 20)
        d["snr_db"] = round(snr, 1)
    if rng.random() < 0.25:
        x = sosfilt(butter(4, 3400, "low", fs=SR, output="sos"), x).astype(np.float32)
        d["lowpass"] = 3400
    if rng.random() < 0.25:  # Kitchen: loud, clipped
        pk = float(np.abs(x).max()) + 1e-9
        over = 10 ** (rng.uniform(0, 12) / 20)
        x = x / pk * over
        if rng.random() < 0.5:
            x = np.tanh(x * 1.5) / np.tanh(1.5) * min(over, 1.0)
            d["soft_clip_db"] = round(20 * np.log10(over), 1)
        else:
            d["hard_clip_db"] = round(20 * np.log10(over), 1)
    else:
        g = float(rng.uniform(-10, 6))
        x = x * 10 ** (g / 20)
        d["gain_db"] = round(g, 1)
    x = np.clip(x, -1.0, 32767 / 32768)
    if rng.random() < 0.15:  # Bedroom: exact digital-silence gaps
        gaps = []
        for _ in range(int(rng.integers(1, 4))):
            g = int(rng.uniform(0.02, 0.15) * SR)
            s = int(rng.integers(0, max(1, len(x) - g)))
            x[s:s + g] = 0.0
            gaps.append((s, g))
        d["gaps"] = gaps
    lead, keep = 0, False
    if rng.random() < 0.7:
        lead = int(rng.uniform(0.5, 1.5) * SR) // 480 * 480  # whole inferences
        if rng.random() < 0.6:
            b = _bg(rng, lead)
            d["lead"] = "audioset"
        else:
            b = rng.standard_normal(lead).astype(np.float32)
            d["lead"] = "noise"
        lvl = float(rng.uniform(-30, -6))
        b = b * (_rms(x) / _rms(b)) * 10 ** (lvl / 20)
        x = np.concatenate([np.clip(b, -1.0, 32767 / 32768), x])
        keep = bool(rng.random() < 0.5)
        d.update(lead_s=round(lead / SR, 2), lead_db=round(lvl, 1), lead_kept=keep)
    y = np.rint(x * 32768.0).astype(np.int16)
    return y, lead, keep, d


def _init_real() -> None:
    global _BG, _RIR, _IO
    _BG = sorted(str(p) for p in BG_DIR.glob("*.wav"))
    _RIR = sorted(str(p) for p in RIR_DIR.glob("*.wav"))
    _IO = load_spec_io()


def _real_job(args):
    import soundfile as sf

    cid, copies, seed = args
    pcm, sr = sf.read(PC_ROOT / "clips" / f"{cid}.wav", dtype="int16")
    assert sr == SR
    s_in, zp = _IO
    rows = []
    for off in OFFSETS_EVAL:
        rows.append((cid, "clean", off, 0, quantize_u16(frontend_u16(pcm[off:]), s_in, zp), {"offset": off}))
    rng = np.random.default_rng(seed)
    for c in range(copies):
        y, lead, keep, d = augment(pcm, rng)
        u = frontend_u16(y)
        lead_frames = lead // 160
        if lead and not keep:
            u = u[lead_frames:]
        rows.append((cid, "aug", c, lead_frames if keep else 0, quantize_u16(u, s_in, zp), d))
    return rows


def prep_real(copies: int, workers: int, seed: int) -> Path:
    from head_exp.common import dev_frame_ok, load_dev_csv

    dev = load_dev_csv(PC_ROOT / "dev_clips.csv")
    dev_frame_ok(dev)
    ids = sorted(dev["id"].tolist())
    jobs = [(cid, copies, seed + i) for i, cid in enumerate(ids)]
    res = {"ids": [], "kind": [], "copy": [], "lead_frames": [], "q": [], "aug": [], "copies": copies, "seed": seed}
    with get_context("spawn").Pool(workers, initializer=_init_real) as pool:
        for rows in pool.imap(_real_job, jobs, chunksize=2):
            for cid, kind, c, lf, q, d in rows:
                res["ids"].append(cid)
                res["kind"].append(kind)
                res["copy"].append(c)
                res["lead_frames"].append(lf)
                res["q"].append(q)
                res["aug"].append(d)
    dst = DATA_DIR / "real.pkl"
    dst.parent.mkdir(parents=True, exist_ok=True)
    with open(dst, "wb") as fh:
        pickle.dump(res, fh, protocol=5)
    n = sum(len(q) for q in res["q"])
    print(f"{len(ids)} clips x (3 clean + {copies} aug) = {len(res['q'])} sequences, {n} frames -> {dst}", flush=True)
    return dst


# ============================================================================ pools (torch, GPU)


def _ragged():
    from mmap_ninja.ragged import RaggedMmap

    return RaggedMmap


class Source:
    """All shards of one source as one indexable list of uint16 [T, 40] entries."""

    def __init__(self, pattern: str):
        Ragged = _ragged()
        self.shards = [Ragged(p) for p in sorted(glob.glob(str(PC_DATA / pattern)))]
        if not self.shards:
            raise FileNotFoundError(pattern)
        self.cum = np.concatenate([[0], np.cumsum([len(r) for r in self.shards])])

    def __len__(self) -> int:
        return int(self.cum[-1])

    def __getitem__(self, g: int) -> np.ndarray:
        s = int(np.searchsorted(self.cum, g, side="right") - 1)
        return np.asarray(self.shards[s][int(g - self.cum[s])])

    def batch(self, gs) -> np.ndarray:
        return np.stack([self[int(g)] for g in gs])


def role1_source(name: str) -> Source:
    return Source(check_source(name))


def _to_dev(model, u16_or_q: np.ndarray, is_u16: bool):
    import torch

    dev = next(model.parameters()).device
    if is_u16:
        x = torch.from_numpy(np.ascontiguousarray(u16_or_q).astype(np.float32)).to(dev) * float(np.float32(0.0390625))
        return model.quantize_input(x).to(torch.int16)
    return torch.from_numpy(np.ascontiguousarray(u16_or_q)).to(dev)


def score_entries(model, src: Source, entries: np.ndarray, bs: int = 384) -> tuple[np.ndarray, np.ndarray]:
    """Peak full-context logit per entry (cold start, as the windows are scored) and its
    inference index. entries: global entry indices."""
    import torch

    peak = np.full(len(entries), -np.inf, np.float32)
    where = np.zeros(len(entries), np.int32)
    with torch.no_grad():
        for b in range(0, len(entries), bs):
            u = src.batch(entries[b:b + bs])
            logit = model(_to_dev(model, u, True), return_logits=True)
            v = logit[:, FULL_CONTEXT:]
            mx, ix = v.max(1)
            peak[b:b + bs] = mx.float().cpu().numpy()
            where[b:b + bs] = ix.cpu().numpy() + FULL_CONTEXT
    return peak, where


def window_starts_for_peaks(peak_idx: np.ndarray, n_inf: int, rng: np.random.Generator) -> np.ndarray:
    """First frame of a 180-frame window whose last 12 outputs hold the peak inference."""
    j = rng.integers(0, 7, len(peak_idx))  # peak 0..6 inferences before the window end
    s = np.clip(peak_idx - (N_OUT - 1) + j, 0, n_inf - N_OUT)
    return (3 * s).astype(np.int64)


def cut_windows(src: Source, entries: np.ndarray, starts: np.ndarray, s_in: float, zp: int) -> np.ndarray:
    out = np.empty((len(entries), L_WIN, 40), np.int8)
    for i, (g, s) in enumerate(zip(entries, starts)):
        u = src[int(g)][int(s):int(s) + L_WIN]
        assert len(u) == L_WIN
        out[i] = quantize_u16(u, s_in, zp)
    return out


def logits_of(model, q: np.ndarray, bs: int = 1024) -> np.ndarray:
    """Float logits (dequantised int8 tensor 67) [N, T // 3] of int8 inputs [N, T, 40]."""
    import torch

    out = []
    with torch.no_grad():
        for b in range(0, len(q), bs):
            out.append(model(_to_dev(model, q[b:b + bs], False), return_logits=True).float().cpu().numpy())
    return np.concatenate(out) if out else np.zeros((0, q.shape[1] // 3), np.float32)


def mine_hard_negatives(model, stock, sources: dict[str, int], *, exclude: dict[str, np.ndarray] | None = None,
                        sub: float = 1.0, seed: int = 0, s_in: float, zp: int, log=print) -> dict:
    """Top-n new hard negatives per Role-1 source for `model` (eval mode, on the GPU).

    Scores every training entry (entry % 10 != 0) of each source (or a `sub` fraction) from a
    cold start, keeps the n entries with the highest full-context peak logit that are not in
    `exclude[source]`, cuts a 180-frame window around each peak and returns, per source,
    {"q": int8 [n, 180, 40], "stock_logit": float32 [n, 60], "entry", "start", "peak"}.
    """
    rng = np.random.default_rng(seed)
    out = {}
    for name, n in sources.items():
        t0 = time.time()
        src = role1_source(name)
        entries = np.arange(len(src))
        entries = entries[is_train_entry(entries)]
        if sub < 1:
            entries = np.sort(rng.choice(entries, int(len(entries) * sub), replace=False))
        if exclude and name in exclude:
            entries = np.setdiff1d(entries, exclude[name])
        peak, where = score_entries(model, src, entries)
        top = np.argsort(-peak, kind="stable")[:n]
        e, pk = entries[top], where[top]
        n_inf = len(src[int(e[0])]) // 3 if len(e) else 0
        starts = window_starts_for_peaks(pk, n_inf, rng)
        q = cut_windows(src, e, starts, s_in, zp)
        assert is_train_entry(e).all()
        out[name] = {"q": q, "stock_logit": logits_of(stock, q), "entry": e, "start": starts, "peak": peak[top]}
        log(f"  mined {name}: {len(entries)} entries scored in {time.time() - t0:.0f}s; kept {len(e)} "
            f"(peak logit {peak[top].min() if len(e) else float('nan'):.2f}..{peak[top].max() if len(e) else float('nan'):.2f})")
    return out


def _save(name: str, arrays: dict) -> None:
    d = DATA_DIR / "pools"
    d.mkdir(parents=True, exist_ok=True)
    for k, v in arrays.items():
        np.save(d / f"{name}.{k}.npy", v)


def prep_pools(a) -> None:
    import torch

    from stock_qat.qat_model import StockMixedNetQAT

    torch.backends.cuda.matmul.allow_tf32 = True
    s_in, zp = load_spec_io()
    stock = StockMixedNetQAT(PC_ROOT / "stock_spec.npz").cuda().eval()
    rng = np.random.default_rng(a.seed)
    meta = {"seed": a.seed, "sources": {}}
    if "synth_pos" in a.what:
        t0 = time.time()
        src = Source(SYNTH_POS)
        pick = np.sort(rng.choice(len(src), min(a.synth_pos_n, len(src)), replace=False))
        q = np.stack([quantize_u16(src[int(g)], s_in, zp) for g in pick])
        _save("synth_pos", {"q": q, "entry": pick})
        meta["synth_pos"] = {"n": len(pick), "T": q.shape[1]}
        print(f"synth_pos: {len(pick)} x {q.shape[1]} frames ({time.time() - t0:.0f}s)", flush=True)
    for name in ROLE1_SOURCES:
        if name not in a.what:
            continue
        t0 = time.time()
        src = role1_source(name)
        allent = np.arange(len(src))
        train = allent[is_train_entry(allent)]
        held = allent[~is_train_entry(allent)]
        n_inf = len(src[0]) // 3
        n_rand, n_mined = a.rand[name], a.mined[name]
        # random training windows
        e = np.sort(rng.choice(train, n_rand, replace=len(train) < n_rand))
        st = 3 * rng.integers(0, n_inf - N_OUT + 1, len(e))
        st = st + rng.integers(0, 3, len(e)) * (st + L_WIN + 2 < len(src[0]))
        q = cut_windows(src, e, st, s_in, zp)
        _save(f"{name}.random", {"q": q, "stock_logit": logits_of(stock, q), "entry": e, "start": st})
        # stock-mined training windows
        mined = mine_hard_negatives(stock, stock, {name: n_mined}, s_in=s_in, zp=zp, seed=a.seed)[name]
        _save(f"{name}.mined", {k: mined[k] for k in ("q", "stock_logit", "entry", "start", "peak")})
        # held-out check windows (entry % 10 == 0), never trained on
        peak, where = score_entries(stock, src, held)
        top = np.argsort(-peak, kind="stable")[: a.held_n]
        he = held[top]
        hs = window_starts_for_peaks(where[top], n_inf, rng)
        hr = np.sort(rng.choice(held, a.held_n, replace=False))
        hrs = 3 * rng.integers(0, n_inf - N_OUT + 1, len(hr))
        hq = np.concatenate([cut_windows(src, he, hs, s_in, zp), cut_windows(src, hr, hrs, s_in, zp)])
        _save(f"{name}.held", {"q": hq, "stock_logit": logits_of(stock, hq),
                               "entry": np.concatenate([he, hr]),
                               "kind": np.r_[np.zeros(len(he), np.int8), np.ones(len(hr), np.int8)]})
        meta["sources"][name] = {"entries": len(src), "train_entries": len(train), "random": len(e),
                                 "mined": len(mined["entry"]), "held": len(hq), "frames_per_entry": len(src[0])}
        print(f"{name}: random {len(e)}, mined {len(mined['entry'])}, held {len(hq)} ({time.time() - t0:.0f}s)", flush=True)
    if "dpe" in a.what:
        t0 = time.time()
        sess = []
        for p in sorted(glob.glob(str(PC_DATA / DPE))):
            r = _ragged()(p)
            for i in range(len(r)):
                sess.append({"shard": Path(p).name, "index": i, "q": quantize_u16(np.asarray(r[i]), s_in, zp)})
        hours = sum(len(s["q"]) // 3 for s in sess) * 0.03 / 3600
        with open(DATA_DIR / "dpe.pkl", "wb") as fh:
            pickle.dump({"sessions": sess, "hours": hours}, fh, protocol=5)
        meta["dpe"] = {"sessions": len(sess), "hours": hours}
        print(f"dinner_party_eval: {len(sess)} sessions, {hours:.2f} h ({time.time() - t0:.0f}s)", flush=True)
    mp = DATA_DIR / "pools_meta.json"
    old = json.loads(mp.read_text()) if mp.exists() else {}
    old.update({k: v for k, v in meta.items() if k != "sources"})
    old.setdefault("sources", {}).update(meta["sources"])
    mp.write_text(json.dumps(old, indent=2))


# ============================================================================ low-pass table (no torch)


def _lp_job(args):
    path, seed = args
    import soundfile as sf
    from scipy.signal import butter, sosfilt

    s_in, zp = _IO
    x, sr = sf.read(path, dtype="float32", always_2d=True)
    x = x[:, 0]
    if sr != SR or len(x) < SR or _rms(x) < 1e-4:
        return None
    rng = np.random.default_rng(seed)
    x = x / (np.abs(x).max() + 1e-9) * 10 ** (rng.uniform(-30, -3) / 20)  # spread of input levels
    y = sosfilt(butter(4, 3400, "low", fs=SR, output="sos"), x).astype(np.float32)
    a = quantize_u16(frontend_u16(np.rint(x * 32767).astype(np.int16)), s_in, zp)
    b = quantize_u16(frontend_u16(np.rint(np.clip(y, -1, 1) * 32767).astype(np.int16)), s_in, zp)
    n = min(len(a), len(b))
    return a[100:n], b[100:n]  # skip the frontend's first second (noise estimate settling)


def prep_lp_table(n_files: int, workers: int, seed: int) -> Path:
    """Per-channel map from a full-band int8 feature value to the mean value the same audio
    gives after a 4th-order 3.4 kHz Butterworth low-pass (Office tablet). Built from Role-1
    AudioSet backgrounds only. Unseen (channel, value) pairs use the channel's median shift."""
    files = sorted(str(p) for p in BG_DIR.glob("*.wav"))
    rng = np.random.default_rng(seed)
    pick = rng.choice(files, min(n_files, len(files)), replace=False)
    tot = np.zeros((40, 256)); cnt = np.zeros((40, 256))
    deltas = [[] for _ in range(40)]
    with get_context("spawn").Pool(workers, initializer=_init_real) as pool:
        for r in pool.imap_unordered(_lp_job, [(f, seed + i) for i, f in enumerate(pick)], chunksize=4):
            if r is None:
                continue
            a, b = r
            ai = a.astype(np.int64) + 128
            for c in range(40):
                np.add.at(tot[c], ai[:, c], b[:, c])
                np.add.at(cnt[c], ai[:, c], 1)
                deltas[c].append((b[:, c].astype(np.int64) - a[:, c])[::7])
    table = np.zeros((40, 256), np.int16)
    v = np.arange(256) - 128
    for c in range(40):
        med = float(np.median(np.concatenate(deltas[c])))
        ok = cnt[c] >= 20
        table[c] = np.where(ok, np.rint(tot[c] / np.maximum(cnt[c], 1)), v + med)
    table = np.clip(table, -128, 127).astype(np.int8)
    dst = DATA_DIR / "lp3400_table.npy"
    np.save(dst, table)
    mean_shift = [float(np.mean(np.concatenate(d))) for d in deltas]
    print(f"lp3400 table from {len(pick)} AudioSet files -> {dst}; mean int8 shift per channel: "
          + " ".join(f"{x:+.1f}" for x in mean_shift), flush=True)
    return dst


def main() -> None:
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("real")
    r.add_argument("--copies", type=int, default=24)
    r.add_argument("--workers", type=int, default=20)
    r.add_argument("--seed", type=int, default=20261206)
    p = sub.add_parser("pools")
    p.add_argument("--what", nargs="+", default=["synth_pos", *ROLE1_SOURCES, "dpe"])
    p.add_argument("--synth-pos-n", type=int, default=80000)
    p.add_argument("--rand", type=json.loads,
                   default={"speech": 60000, "dinner_party": 60000, "no_speech": 40000, "synth_neg": 20000})
    p.add_argument("--mined", type=json.loads,
                   default={"speech": 30000, "dinner_party": 30000, "no_speech": 30000, "synth_neg": 15000})
    p.add_argument("--held-n", type=int, default=3000)
    p.add_argument("--seed", type=int, default=7)
    t = sub.add_parser("lp_table")
    t.add_argument("--files", type=int, default=600)
    t.add_argument("--workers", type=int, default=20)
    t.add_argument("--seed", type=int, default=34)
    a = ap.parse_args()
    if a.cmd == "lp_table":
        prep_lp_table(a.files, a.workers, a.seed)
    elif a.cmd == "real":
        prep_real(a.copies, a.workers, a.seed)
    else:
        prep_pools(a)


if __name__ == "__main__":
    main()
