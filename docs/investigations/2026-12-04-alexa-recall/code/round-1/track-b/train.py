"""Train an openWakeWord-format classifier head ([1,16,96] -> [1,1]) on frozen embeddings.

Data (see feats.py; all from dev folds, fold-pure):
- real positives: augmented judged-yes device clips, whole sequences. Where the word sits in
  a real clip is unknown, so the loss is multiple-instance over pairs of consecutive windows:
  clip logit = max_t min(z_t, z_t+1).
- synthetic positives: TTS "Alexa" (track C's piper output) placed in device backgrounds; the
  same MIL over windows from the word end to +0.9 s, and with hard negatives on, windows that
  end before the word starts are negatives.
- real hard negatives (optional): augmented judged-no device clips; every window is a negative
  and the clip's highest window gets extra weight.
- general negatives: openWakeWord's precomputed ACAV100M windows (memory-mapped slices),
  hardest 25% of each batch.

Init: from scratch, in the openWakeWord classifier shape (1536-128-128-1, ReLU).

Inputs under $TB_DATA (default data): feats/ (feats.py), oww_features/acav/ (dl_acav.py),
oww_features/validation_set_features.npy and dataset.parquet.

Outputs in <out>/: model.pt, config.json, oof.pkl (raw logits per held-out clip window at the
evaluation offset, if a fold is held out), val_logits.npy (logits on the 10.7 h upstream
validation stream, used for calibration only).

Usage: python train.py --out work/<name>/fold0 --holdout-fold 0 ...
       --holdout-fold -1 trains on all four dev folds (the final model, in work/<name>/all).
"""

from __future__ import annotations

import argparse
import json
import os
import pickle
import time
from pathlib import Path

import numpy as np
import pandas as pd
import torch
import torch.nn.functional as F
from torch import nn

DATA = Path(os.environ.get("TB_DATA", "data"))
FEATS = DATA / "feats"
ACAV = DATA / "oww_features" / "acav"
VAL = DATA / "oww_features" / "validation_set_features.npy"


class Head(nn.Module):
    def __init__(self, h=128, dropout=0.0):
        super().__init__()
        self.l0, self.l1, self.l2 = nn.Linear(1536, h), nn.Linear(h, h), nn.Linear(h, 1)
        self.dropout = dropout

    def _rest(self, x):
        x = F.relu(self.l1(F.relu(x)))
        return self.l2(x).squeeze(-1)

    def forward(self, x):  # windows x [..., 16, 96] -> logit [...]
        x = x.reshape(*x.shape[:-2], 1536)
        return self._rest(self.l0(x))

    def seq(self, S):
        """S [B, T, 96] embedding sequences -> logits [B, T-15] of every 16-frame window
        (window j = S[:, j:j+16]). The first layer as a 1-D convolution: same maths as
        forward() on each window, without materialising the windows."""
        if self.training and self.dropout > 0:
            S = F.dropout(S, self.dropout)
        w = self.l0.weight.reshape(-1, 16, 96).permute(0, 2, 1)  # [H, 96, 16]
        y = F.conv1d(S.transpose(1, 2), w, self.l0.bias).transpose(1, 2)  # [B, T-15, H]
        return self._rest(y)


class Seqs:
    """Embedding sequences -> padded window tensors."""

    def __init__(self, name, keep: np.ndarray | None = None):
        self.E = np.load(FEATS / f"{name}.npy", mmap_mode="r")
        m = pd.read_parquet(FEATS / f"{name}.parquet")
        self.meta = m[keep].reset_index(drop=True) if keep is not None else m
        self.warm = np.load(FEATS / "warm.npy").astype(np.float16)
        self.start = self.meta.start.to_numpy()
        self.len = self.meta.len.to_numpy()

    def __len__(self):
        return len(self.meta)

    def batch(self, idx, lo=None, hi=None):
        """Sequences S [B, T, 96] (warm prefix + embeddings, zero-padded) for Head.seq, and a
        mask [B, T-15] over its windows. Window index j = chunk c + 1. Optional per-sequence
        chunk ranges [lo, hi)."""
        fulls, rng_ = [], []
        for j, i in enumerate(idx):
            st, ln = self.start[i], self.len[i]
            fulls.append(np.concatenate([self.warm, self.E[st : st + ln]]))
            a = 0 if lo is None else min(max(0, int(lo[j])), ln - 1)
            b = ln if hi is None else min(ln, int(hi[j]))
            rng_.append((a, max(b, a + 1)))
        T = max(len(f) for f in fulls)
        S = np.zeros((len(fulls), T, 96), np.float32)
        mask = np.zeros((len(fulls), T - 15), bool)
        for j, (f, (a, b)) in enumerate(zip(fulls, rng_)):
            S[j, : len(f)] = f
            mask[j, a + 1 : b + 1] = True
        return torch.from_numpy(S), torch.from_numpy(mask)


def mil_logit(z, mask):
    """MIL over consecutive pairs: max over t of min(z_t, z_t+1), masked. z,mask [B,L]."""
    pair = torch.minimum(z[:, 1:], z[:, :-1])
    pm = mask[:, 1:] & mask[:, :-1]
    pair = pair.masked_fill(~pm, -1e4)
    single = z.masked_fill(~mask, -1e4)  # a single window can fire if it is very high
    return torch.maximum(pair.max(1).values, single.max(1).values - 2.0)


class Acav:
    def __init__(self):
        self.parts = [np.load(f, mmap_mode="r") for f in sorted(ACAV.glob("slice_*.npy"))]
        self.n = np.array([len(p) for p in self.parts])

    def sample(self, n, rng):
        k = rng.integers(0, len(self.parts), n)
        out = np.empty((n, 16, 96), np.float16)
        for p in np.unique(k):
            sel = np.flatnonzero(k == p)
            rows = np.sort(rng.integers(0, self.n[p], len(sel)))
            out[sel] = self.parts[p][rows]
        return torch.from_numpy(out.astype(np.float32))


def val_windows_logits(model, chunk=200_000):
    v = np.load(VAL, mmap_mode="r")
    out = []
    with torch.no_grad():
        for a in range(0, len(v) - 15, chunk):
            b = min(len(v) - 15, a + chunk)
            idx = np.arange(a, b)[:, None] + np.arange(16)[None, :]
            out.append(model(torch.from_numpy(np.asarray(v[idx], np.float32))).numpy())
    return np.concatenate(out)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--holdout-fold", type=int, required=True)
    ap.add_argument("--hardneg", type=int, default=1)
    ap.add_argument("--synth", type=int, default=1)
    ap.add_argument("--real", type=int, default=1)
    ap.add_argument("--steps", type=int, default=3000)
    ap.add_argument("--lr", type=float, default=None)
    ap.add_argument("--w-gen", type=float, default=3.0)
    ap.add_argument("--w-hn", type=float, default=1.0)
    ap.add_argument("--n-seq", type=int, default=48)
    ap.add_argument("--n-gen", type=int, default=2048)
    ap.add_argument("--dropout", type=float, default=0.1)  # on embeddings
    ap.add_argument("--hidden", type=int, default=128)
    ap.add_argument("--threads", type=int, default=8)
    ap.add_argument("--seed", type=int, default=0)
    a = ap.parse_args()
    torch.set_num_threads(a.threads)
    torch.manual_seed(a.seed)
    rng = np.random.default_rng(a.seed)
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    lr = a.lr or 1e-3

    keep_fold = lambda m: (m.fold != a.holdout_fold).to_numpy()  # noqa: E731
    real_meta = pd.read_parquet(FEATS / "real_aug.parquet")
    pos_r = Seqs("real_aug", keep_fold(real_meta) & (real_meta.label == "yes").to_numpy())
    neg_r = Seqs("real_aug", keep_fold(real_meta) & (real_meta.label == "no").to_numpy())
    syn_meta = pd.read_parquet(FEATS / "synth.parquet")
    syn = Seqs("synth", keep_fold(syn_meta))
    acav = Acav()

    model = Head(a.hidden, a.dropout)
    opt = torch.optim.Adam(model.parameters(), lr=lr)
    sched = (torch.optim.lr_scheduler.OneCycleLR(opt, max_lr=lr, total_steps=a.steps, pct_start=0.1)
             if a.steps > 0 else None)  # --steps 0: no training
    bce = F.binary_cross_entropy_with_logits
    log = []
    t0 = time.time()
    for step in range(a.steps):
        model.train()
        loss = torch.zeros(())
        parts = {}
        if a.real:
            x, m = pos_r.batch(rng.integers(0, len(pos_r), a.n_seq))
            parts["pos_real"] = bce(mil_logit(model.seq(x), m), torch.ones(len(x)))
        if a.synth:
            idx = rng.integers(0, len(syn), a.n_seq)
            r = syn.meta.iloc[idx]
            x, m = syn.batch(idx, lo=r.end.to_numpy() - 1, hi=r.end.to_numpy() + 11)
            parts["pos_syn"] = bce(mil_logit(model.seq(x), m), torch.ones(len(x)))
            if a.hardneg:
                pre = r.onset.to_numpy() - 1
                ok = np.flatnonzero(pre > 0)
                if len(ok):
                    x, m = syn.batch(idx[ok], lo=np.zeros(len(ok)), hi=pre[ok])
                    z = model.seq(x)
                    parts["neg_pre"] = 0.5 * bce(z[m], torch.zeros(int(m.sum())))
        if a.hardneg:
            x, m = neg_r.batch(rng.integers(0, len(neg_r), a.n_seq))
            z = model.seq(x)
            zmax = z.masked_fill(~m, -1e4).max(1).values
            parts["neg_real"] = a.w_hn * (bce(z[m], torch.zeros(int(m.sum()))) + bce(zmax, torch.zeros(len(zmax))))
        z = model(acav.sample(a.n_gen, rng))
        lg = bce(z, torch.zeros(len(z)), reduction="none")
        parts["neg_gen"] = a.w_gen * lg.topk(len(lg) // 4).values.mean()
        loss = sum(parts.values())
        opt.zero_grad()
        loss.backward()
        opt.step()
        sched.step()
        if step % 250 == 0 or step == a.steps - 1:
            rec = {"step": step, "t": round(time.time() - t0), **{k: round(float(v.detach()), 4) for k, v in parts.items()}}
            log.append(rec)
            print(json.dumps(rec), flush=True)

    model.eval()
    torch.save(model.state_dict(), out / "model.pt")
    (out / "config.json").write_text(json.dumps({**vars(a), "lr": lr, "log": log}, indent=1))
    np.save(out / "val_logits.npy", val_windows_logits(model).astype(np.float32))
    if a.holdout_fold >= 0:
        ev = Seqs("eval")
        df = pd.read_parquet(DATA / "dataset.parquet")
        df = df[df.wake_word == "Alexa"]
        ids = set(df[(df.fold == a.holdout_fold) & (~df.holdout)].id)
        sel = np.flatnonzero(ev.meta.id.isin(ids).to_numpy())
        res = {}
        with torch.no_grad():
            for i in sel:
                x, m = ev.batch([i])
                res[ev.meta.id[i]] = model.seq(x)[0][m[0]].numpy()
        with open(out / "oof.pkl", "wb") as f:
            pickle.dump(res, f)
    print("done", out, round(time.time() - t0), "s", flush=True)


if __name__ == "__main__":
    main()
