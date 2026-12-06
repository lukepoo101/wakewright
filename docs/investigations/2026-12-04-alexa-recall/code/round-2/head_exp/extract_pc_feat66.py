"""Exact stock tensor-66 features ([N, 320] int8) + stock logits on the GPU (torch, mmap_ninja).

Runs StockMixedNetQAT's backbone (bit-exact vs LiteRT/XNNPACK, see stock_qat) over the
precomputed microWakeWord spectrograms (uint16, float = u16 * 0.0390625) and the augmented
real dev clips, and stores tensor 66 for head training:

| source | kind | stored |
| --- | --- | --- |
| speech, dinner_party, no_speech (kahrendt, Role 1) | mined | every entry is scored; per entry one L-inference segment around the stock peak if the peak logit >= --mine-logit (top --mine-max by peak), plus --rand random segments |
| synth_neg, synth_negall (training split) | mined | as above (synth_neg drops the sound-alikes stock accepts; synth_negall keeps them, including "Alexa's not here") |
| synth_pos (training / validation split) | tail | last L_POS inferences of --pos-n random entries (the word ends ~0.1-0.2 s before the clip end) |
| aug_real ($R2_PC_ROOT/work/aug_real.pkl) | full | whole sequences, clip id + copy kept for the fold filter |
| dinner_party_eval (kahrendt, never trained on) | stream | each session from one cold start, whole |

Mined sources also keep a deterministic 10% of entries (entry index % 10 == 0) out of
training as a held-out "read-speech/TV/music hard-negative" check (split == 1).

Kahrendt entries are scored from a cold start (left zero padding), as the trainer saw them.

  PYTHONPATH=round-2 python -m head_exp.extract_pc_feat66 [--sources ...]
Reads the feature sets under $R2_PC_DATA (default data) and $R2_PC_ROOT/stock_spec.npz
(R2_PC_ROOT defaults to the working directory). Output: $R2_PC_ROOT/work/feat/<source>.pkl
"""

from __future__ import annotations

import argparse
import glob
import os
import pickle
import time
from pathlib import Path

import numpy as np
import torch

ROOT = Path(os.environ.get("R2_PC_ROOT", "."))
DATA = Path(os.environ.get("R2_PC_DATA", "data"))
SCALE = np.float32(0.0390625)
L_NEG = 12  # inferences per mined/random negative segment (>= window + 1 for the 2-mean gate)
L_POS = 40  # tail inferences kept per synthetic positive
SOURCES = {
    "speech": "negative_datasets/speech/training/*_mmap",
    "dinner_party": "negative_datasets/dinner_party/training/*_mmap",
    "no_speech": "negative_datasets/no_speech/training/*_mmap",
    "synth_negall": "features/synth_negall/training/*_mmap",
    "synth_neg": "features/synth_neg/training/*_mmap",
    "synth_pos": "features/synth_pos/training/*_mmap",
    "synth_pos_val": "features/synth_pos/validation/*_mmap",
    "dinner_party_eval": "negative_datasets/dinner_party_eval/*/*_mmap",
}


def _ragged():
    from mmap_ninja.ragged import RaggedMmap

    return RaggedMmap


class Backbone:
    def __init__(self, device: str = "cuda"):
        from stock_qat.qat_model import StockMixedNetQAT

        self.m = StockMixedNetQAT(ROOT / "stock_spec.npz").to(device).eval()
        self.dev = device
        self.feat_zp = self.m.meta["dense"]["in_zp"]
        self.logit_zp = self.m.meta["dense"]["out_zp"]

    @torch.no_grad()
    def __call__(self, u16: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        """uint16 [B, T, 40] -> (int8 tensor 66 [B, N, 320], int8 stock logits [B, N])."""
        x = torch.from_numpy(np.ascontiguousarray(u16).astype(np.float32) * SCALE).to(self.dev)
        feat, feati = self.m.backbone(x)
        logit = self.m.forward_head(feat, True, feat_int=feati)
        q66 = (feati + self.feat_zp).round().to(torch.int8)
        q67 = (torch.round(logit / self.m.dense_out_scale) + self.logit_zp).clamp(-128, 127).to(torch.int8)
        return q66.cpu().numpy(), q67.cpu().numpy()


def iter_entries(pattern: str, sub: float = 1.0, seed: int = 0):
    """Yield (global entry index, uint16 [T, 40]) over all shards matching `pattern`."""
    Ragged = _ragged()
    rng = np.random.default_rng(seed)
    g = 0
    for p in sorted(glob.glob(str(DATA / pattern))):
        r = Ragged(p)
        n = len(r)
        keep = np.ones(n, bool) if sub >= 1 else rng.random(n) < sub
        for i in range(n):
            if keep[i]:
                yield g + i, r[i]
        g += n


def batched(it, bs: int):
    buf = []
    for e in it:
        buf.append(e)
        if len(buf) == bs:
            yield buf
            buf = []
    if buf:
        yield buf


def mine(bb: Backbone, name: str, mine_logit: float, mine_max: int, n_rand: int, sub: float, bs: int = 256,
         seed: int = 0) -> dict:
    """Score every entry; keep one segment per entry around its stock peak (if above the
    threshold) and random segments. Returns the source dict."""
    rng = np.random.default_rng(seed)
    thr_q = int(np.floor(mine_logit / float(bb.m.dense_out_scale))) + bb.logit_zp
    peaks, mined_f, mined_l, mined_e, mined_s = [], [], [], [], []
    rand_f, rand_l, rand_e = [], [], []
    n_entries, n_inf = 0, 0
    # reservoir for random segments
    seen = 0
    t0 = time.time()
    for batch in batched(iter_entries(SOURCES[name], sub, seed), bs):
        by_len: dict[int, list] = {}
        for gi, u in batch:
            by_len.setdefault(len(u), []).append((gi, u))
        for T, items in by_len.items():
            if T < 3 * L_NEG:
                continue
            q66, q67 = bb(np.stack([u for _, u in items]))
            N = q66.shape[1]
            for j, (gi, _) in enumerate(items):
                n_entries += 1
                n_inf += N
                lq = q67[j]
                pk = int(lq.argmax())
                peaks.append(int(lq[pk]))
                if lq[pk] >= thr_q:
                    s = min(max(pk - (L_NEG - 4), 0), N - L_NEG)
                    mined_f.append(q66[j, s : s + L_NEG].copy())
                    mined_l.append(lq[s : s + L_NEG].copy())
                    mined_e.append(gi)
                    mined_s.append(int(lq[pk]))
                    if len(mined_f) > 3 * mine_max:  # keep memory bounded: prune to the top
                        o = np.argsort(mined_s)[::-1][:mine_max]
                        mined_f = [mined_f[k] for k in o]
                        mined_l = [mined_l[k] for k in o]
                        mined_e = [mined_e[k] for k in o]
                        mined_s = [mined_s[k] for k in o]
                seen += 1
                s = int(rng.integers(0, N - L_NEG + 1))
                if len(rand_f) < n_rand:
                    rand_f.append(q66[j, s : s + L_NEG].copy())
                    rand_l.append(lq[s : s + L_NEG].copy())
                    rand_e.append(gi)
                else:
                    r = int(rng.integers(0, seen))
                    if r < n_rand:
                        rand_f[r] = q66[j, s : s + L_NEG].copy()
                        rand_l[r] = lq[s : s + L_NEG].copy()
                        rand_e[r] = gi
    o = np.argsort(mined_s, kind="stable")[::-1][:mine_max]
    out = {
        "name": name, "kind": "segments", "L": L_NEG, "mine_logit": mine_logit, "thr_q": thr_q,
        "n_entries": n_entries, "hours": n_inf * 0.03 / 3600, "peak_q": np.asarray(peaks, np.int8),
        "mined": {"q66": np.stack([mined_f[k] for k in o]) if len(o) else np.zeros((0, L_NEG, 320), np.int8),
                  "q67": np.stack([mined_l[k] for k in o]) if len(o) else np.zeros((0, L_NEG), np.int8),
                  "entry": np.asarray([mined_e[k] for k in o], np.int64)},
        "random": {"q66": np.stack(rand_f), "q67": np.stack(rand_l), "entry": np.asarray(rand_e, np.int64)},
    }
    for part in ("mined", "random"):
        out[part]["split"] = (out[part]["entry"] % 10 == 0).astype(np.int8)  # 1 = held out of training
    print(f"{name}: {n_entries} entries ({out['hours']:.1f} h) in {time.time() - t0:.0f}s; "
          f"peak>=thr {(out['peak_q'] >= thr_q).sum()} kept {len(o)} mined + {len(rand_f)} random", flush=True)
    return out


def tail(bb: Backbone, name: str, n: int, bs: int = 256, seed: int = 0) -> dict:
    """Last L_POS inferences of n random entries (synthetic positives)."""
    Ragged = _ragged()
    shards = [Ragged(p) for p in sorted(glob.glob(str(DATA / SOURCES[name])))]
    sizes = np.array([len(r) for r in shards])
    rng = np.random.default_rng(seed)
    pick = np.sort(rng.choice(sizes.sum(), size=min(n, sizes.sum()), replace=False))
    cum = np.concatenate([[0], np.cumsum(sizes)])
    f, lg, ent, peak_pos = [], [], [], []
    for b in range(0, len(pick), bs):
        items = []
        for gi in pick[b : b + bs]:
            s = int(np.searchsorted(cum, gi, side="right") - 1)
            items.append((gi, shards[s][int(gi - cum[s])]))
        by_len: dict[int, list] = {}
        for gi, u in items:
            by_len.setdefault(len(u), []).append((gi, u))
        for T, its in by_len.items():
            q66, q67 = bb(np.stack([u for _, u in its]))
            N = q66.shape[1]
            if N < L_POS:
                continue
            f.append(q66[:, N - L_POS :])
            lg.append(q67[:, N - L_POS :])
            ent.extend(gi for gi, _ in its)
            peak_pos.extend((N - 1 - q67.argmax(1)).tolist())
    out = {"name": name, "kind": "tail", "L": L_POS, "q66": np.concatenate(f), "q67": np.concatenate(lg),
           "entry": np.asarray(ent, np.int64), "peak_from_end": np.asarray(peak_pos, np.int16)}
    pf = out["peak_from_end"]
    print(f"{name}: {len(ent)} tails; stock peak inferences from end: median {np.median(pf):.0f}, "
          f"p90 {np.percentile(pf, 90):.0f}, within last {L_POS}: {(pf < L_POS).mean():.1%}", flush=True)
    return out


def stream(bb: Backbone, name: str) -> dict:
    """Whole sessions, each from one cold start."""
    Ragged = _ragged()
    sess = []
    for p in sorted(glob.glob(str(DATA / SOURCES[name]))):
        r = Ragged(p)
        for i in range(len(r)):
            u = r[i]
            q66, q67 = bb(u[None])
            sess.append({"shard": Path(p).name, "index": i, "q66": q66[0], "q67": q67[0]})
    hours = sum(len(s["q67"]) for s in sess) * 0.03 / 3600
    print(f"{name}: {len(sess)} sessions, {hours:.2f} h", flush=True)
    return {"name": name, "kind": "stream", "sessions": sess, "hours": hours}


def aug_real(bb: Backbone) -> dict:
    with open(ROOT / "work" / "aug_real.pkl", "rb") as fh:
        a = pickle.load(fh)
    q66s, q67s = [], []
    for u in a["u16"]:
        q66, q67 = bb(u[None])
        q66s.append(q66[0])
        q67s.append(q67[0])
    lead_inf = [lf // 3 for lf in a["lead_frames"]]
    print(f"aug_real: {len(q66s)} sequences, {sum(len(x) for x in q67s)} inferences", flush=True)
    return {"name": "aug_real", "kind": "clips", "ids": a["ids"], "copy": a["copy"], "lead_inf": lead_inf,
            "aug": a["aug"], "q66": q66s, "q67": q67s}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--sources", nargs="+", default=["aug_real", "dinner_party_eval", "synth_pos", "synth_pos_val",
                                                     "synth_neg", "synth_negall", "dinner_party", "no_speech", "speech"])
    ap.add_argument("--mine-logit", type=float, default=-4.0)
    ap.add_argument("--mine-max", type=int, default=60000)
    ap.add_argument("--rand", type=int, default=20000)
    ap.add_argument("--pos-n", type=int, default=24000)
    ap.add_argument("--sub", type=float, default=1.0, help="fraction of entries scored (mined sources)")
    a = ap.parse_args()
    torch.backends.cuda.matmul.allow_tf32 = True
    bb = Backbone()
    dst = ROOT / "work" / "feat"
    dst.mkdir(parents=True, exist_ok=True)
    for s in a.sources:
        t0 = time.time()
        if s == "aug_real":
            res = aug_real(bb)
        elif s == "dinner_party_eval":
            res = stream(bb, s)
        elif s == "synth_pos":
            res = tail(bb, s, a.pos_n)
        elif s == "synth_pos_val":
            res = tail(bb, s, 3000, seed=1)
        else:
            res = mine(bb, s, a.mine_logit, a.mine_max, a.rand, a.sub)
        with open(dst / f"{s}.pkl", "wb") as fh:
            pickle.dump(res, fh, protocol=5)
        print(f"  -> {dst / (s + '.pkl')} ({time.time() - t0:.0f}s)", flush=True)


if __name__ == "__main__":
    main()
