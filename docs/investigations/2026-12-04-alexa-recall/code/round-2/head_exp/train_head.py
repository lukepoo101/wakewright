"""Fold-isolated fine-tuning of the stock Dense(320 -> 1) head on exact tensor-66 features
(GPU, torch). The backbone is frozen, so tensor 66 is stock's bit-for-bit and the
trained head can be patched into stock alexa.tflite in place (patch_heads.py, where LiteRT is installed).

Data (extract_pc_feat66.py; $R2_PC_ROOT/work/feat/*.pkl, and $R2_PC_ROOT/work/feat66_stock.pkl,
a copy of stock_qat.extract_features' stock cache):
- real dev clips, whole 3 s replays at the 3 eval offsets (clean) and optionally the
  augmented copies; a fold-k model sees only clips with fold != k (asserted);
- synthetic positives: the last 40 inferences of each clip;
- negatives: mined (stock peak logit >= -4) + random 12-inference segments of kahrendt
  speech / dinner_party / no_speech and synthetic sound-alikes (synth_neg; synth_negall off by
  default), training split only.

Loss (every term is a weighted mean over its batch):
- real / synthetic positives: -log s, s = max_t min(m_t, m_t+1), m = sliding mean of
  sigmoid(logit) over w inferences (the tablet's 2-mean confirmation gate);
- real judged-no clips and negative segments: -log(1 - max_t m_t);
- asymmetric distillation on kahrendt negative segments: mean relu(logit - logit_stock)^2;
- L2-SP: lambda_sp * sum((theta - theta_stock) / std(w_stock))^2 over the 321 head values.
Fixed schedule: Adam, linear warm-up then cosine decay to 0, EMA of the weights; the final
EMA weights are exported. Nothing is selected on the scored fold.

Outputs per experiment ($R2_PC_ROOT/work/head_exp/<exp>/):
  f<k>/head.npz (dense.weight/bias/weight_scale), config.json,
  eval.pkl: OOF u8 per fold-k dev clip and offset, u8 per dinner_party_eval session and held-out
  negative segments for each fold model (and for stock under exp "stock").

  PYTHONPATH=round-2 python -m head_exp.train_head --exp H0_linear_mild
R2_PC_ROOT defaults to the working directory.
"""

from __future__ import annotations

import argparse
import copy
import json
import math
import os
import pickle
import time
from pathlib import Path

import numpy as np
import torch

from .common import FOLDS, fold_eval_ids, load_dev_csv, neg_gate_score, pos_gate_score, real_rows_for_fold

ROOT = Path(os.environ.get("R2_PC_ROOT", "."))
FEAT = ROOT / "work" / "feat"
NEG_SOURCES = ("speech", "dinner_party", "no_speech", "synth_neg", "synth_negall")

BASE = dict(
    steps=3000, lr=2e-3, warmup=100, ema=0.998, seed=0, weight_scale_mode="fixed", w=3,
    lambda_sp=0.1, lambda_kd=1.0,
    bs_real=64, bs_synth=128, bs_neg=256,
    w_real_pos=1.0, w_real_neg=1.0, w_synth_pos=1.0, near_miss_w=1.0, use_aug=False,
    # synth_negall keeps the sound-alikes stock accepts (Round 1: training on them costs recall),
    # so the filtered synth_neg is used and synth_negall is off unless asked for.
    w_neg={"speech": 1.0, "dinner_party": 1.0, "no_speech": 1.0, "synth_neg": 1.0, "synth_negall": 0.0},
)
EXPERIMENTS = {
    "H0_linear_mild": dict(),
    "H1_linear_med": dict(lambda_sp=1e-2, w_neg={"speech": 3.0, "dinner_party": 3.0, "no_speech": 3.0,
                                                  "synth_neg": 1.0, "synth_negall": 0.0}),
}
EXPERIMENTS["H2_linear_pos_only"] = dict(EXPERIMENTS["H1_linear_med"], w_real_neg=0.0)
EXPERIMENTS["H3_linear_w5_gate"] = dict(EXPERIMENTS["H1_linear_med"], w=5, near_miss_w=3.0, use_aug=True)
# H4: the best of H0-H3 on dev OOF at matched dinner_party_eval FA/h (H3) with dynamic weight scales.
EXPERIMENTS["H4_linear_dynamic_scale"] = dict(EXPERIMENTS["H3_linear_w5_gate"], weight_scale_mode="dynamic")
# H5 (extra): H3 with real positives weighted 4x and default negative weights, to test whether the
# linear head can move recall at matched FA at all.
EXPERIMENTS["H5_linear_realpos_heavy"] = dict(EXPERIMENTS["H3_linear_w5_gate"], w_real_pos=4.0,
                                              w_neg=dict(BASE["w_neg"]))


def config(exp: str, overrides: dict | None = None) -> dict:
    c = copy.deepcopy(BASE) | copy.deepcopy(EXPERIMENTS[exp])
    c |= overrides or {}
    c["exp"] = exp
    return c


# ----------------------------------------------------------------------------- data


def _pad(seqs: list[np.ndarray]):
    T = max(len(s) for s in seqs)
    x = np.zeros((len(seqs), T, 320), np.int8)
    m = np.zeros((len(seqs), T), np.float32)
    for i, s in enumerate(seqs):
        x[i, : len(s)] = s
        m[i, : len(s)] = 1
    return x, m


class Data:
    """Everything on the GPU as int8; batches are index draws."""

    def __init__(self, dev, device: str = "cuda"):
        self.dev_df = dev
        self.device = device
        with open(ROOT / "work" / "feat66_stock.pkl", "rb") as fh:
            clean = pickle.load(fh)
        self.offsets = clean["offsets"]
        ids = list(dev["id"])
        self.clean_q66 = {c: clean["q66"][c] for c in ids}
        self.clean_u8 = {c: clean["u8"][c] for c in ids}
        with open(FEAT / "aug_real.pkl", "rb") as fh:
            a = pickle.load(fh)
        assert set(a["ids"]) <= set(ids), "augmented copies of non-dev clips"
        # every real sequence in one padded tensor: clean (clip x offset) rows, then augmented copies
        seqs = [s for c in ids for s in clean["q66"][c]] + list(a["q66"])
        self.real_ids = [c for c in ids for _ in clean["q66"][c]] + list(a["ids"])
        self.real_aug = np.array([False] * (len(seqs) - len(a["ids"])) + [True] * len(a["ids"]))
        x, m = _pad(seqs)
        self.real_x, self.real_m = torch.from_numpy(x).to(device), torch.from_numpy(m).to(device)
        with open(FEAT / "synth_pos.pkl", "rb") as fh:
            sp = pickle.load(fh)
        self.synth_pos = torch.from_numpy(sp["q66"]).to(device)
        self.neg, self.neg_l, self.neg_eval = {}, {}, {}
        for s in NEG_SOURCES:
            with open(FEAT / f"{s}.pkl", "rb") as fh:
                d = pickle.load(fh)
            q66 = np.concatenate([d["mined"]["q66"], d["random"]["q66"]])
            q67 = np.concatenate([d["mined"]["q67"], d["random"]["q67"]])
            split = np.concatenate([d["mined"]["split"], d["random"]["split"]])
            kind = np.concatenate([np.zeros(len(d["mined"]["split"]), np.int8),
                                   np.ones(len(d["random"]["split"]), np.int8)])
            tr = split == 0
            self.neg[s] = torch.from_numpy(q66[tr]).to(device)
            self.neg_l[s] = torch.from_numpy(q67[tr]).to(device)
            self.neg_eval[s] = {"q66": q66[~tr], "q67": q67[~tr], "kind": kind[~tr]}
        with open(FEAT / "dinner_party_eval.pkl", "rb") as fh:
            self.dpe = pickle.load(fh)

    def fold_indices(self, k: int, use_aug: bool) -> dict:
        """Rows of the real tensor a fold-k model may train on, per label (fold != k only)."""
        return real_rows_for_fold(self.real_ids, self.real_aug, self.dev_df, k, use_aug)


# ----------------------------------------------------------------------------- model


def make_model(spec_path: Path, mode: str, device: str):
    from stock_qat.qat_model import StockMixedNetQAT

    m = StockMixedNetQAT(spec_path, weight_scale_mode=mode).to(device)
    for n, p in m.named_parameters():
        p.requires_grad_(n in ("dense_weight", "dense_bias"))
    return m


def head_probs(m, q66: torch.Tensor, soft: bool = True):
    """(logit, p) on int8 tensor-66 [..., 320]; p = sigmoid(logit) (soft) or exact u8/255."""
    logit = m.forward_head(q66, return_logits=True)
    if soft:
        return logit, torch.sigmoid(logit)
    return logit, m.forward_head(q66, return_logits=False)


@torch.no_grad()
def u8_of(m, q66, bs: int = 4096) -> np.ndarray:
    """Exact deployed uint8 output for int8 tensor-66 [N, 320] or [S, L, 320]."""
    x = torch.as_tensor(np.asarray(q66))
    out = []
    for b in range(0, len(x), bs):
        p = m.forward_head(x[b : b + bs].to(m.dense_weight.device), return_logits=False)
        out.append(torch.round(p * 255).to(torch.uint8).cpu().numpy())
    return np.concatenate(out) if out else np.zeros((0,) + tuple(x.shape[1:-1]), np.uint8)


def train_fold(data: Data, cfg: dict, k: int, spec_path: Path, log) -> tuple:
    dev = data.device
    torch.manual_seed(cfg["seed"] * 100 + k)
    g = torch.Generator(device=dev).manual_seed(cfg["seed"] * 100 + k)
    m = make_model(spec_path, cfg["weight_scale_mode"], dev)
    w0 = m.dense_weight.detach().clone()
    b0 = m.dense_bias.detach().clone()
    sig0 = float(w0.std())
    idx = data.fold_indices(k, cfg["use_aug"])
    d = data.dev_df
    nm = set(d["id"][(d["subset"] == "near_miss") & (d["label"] == "yes")].tolist())

    def pool(lab):
        rows = idx[lab]
        ids = [data.real_ids[i] for i in rows]
        w = np.array([cfg["near_miss_w"] if (lab == "yes" and c in nm) else 1.0 for c in ids])
        aug = data.real_aug[rows]
        # half the draws clean, half augmented (when augmentation is on)
        pr = np.ones(len(rows)) if aug.all() or (~aug).all() else np.where(aug, 0.5 / aug.sum(), 0.5 / (~aug).sum())
        return (torch.as_tensor(rows, device=dev), torch.tensor(pr / pr.sum(), device=dev),
                torch.tensor(w, device=dev, dtype=torch.float32))

    pools = {lab: pool(lab) for lab in ("yes", "no")}

    def real_batch(lab):
        rows, pr, wts = pools[lab]
        sel = torch.multinomial(pr, cfg["bs_real"], replacement=True, generator=g)
        r = rows[sel]
        return data.real_x[r], data.real_m[r], wts[sel]

    params = [m.dense_weight, m.dense_bias]
    opt = torch.optim.Adam(params, lr=cfg["lr"])
    ema = [p.detach().clone() for p in params]
    steps, w = cfg["steps"], cfg["w"]
    eps = 1e-7
    t0 = time.time()
    for step in range(steps):
        lr = cfg["lr"] * (min(1.0, (step + 1) / cfg["warmup"]) *
                          0.5 * (1 + math.cos(math.pi * min(1.0, step / steps))))
        for pg in opt.param_groups:
            pg["lr"] = lr
        terms = {}
        # real positives (gate MIL)
        x, mk, wt = real_batch("yes")
        _, p = head_probs(m, x)
        s = pos_gate_score(p, mk, w)
        terms["real_pos"] = cfg["w_real_pos"] * (-(torch.log(s.clamp_min(eps))) * wt).sum() / wt.sum()
        if cfg["w_real_neg"] > 0:
            x, mk, wt = real_batch("no")
            _, p = head_probs(m, x)
            s = neg_gate_score(p, mk, w)
            terms["real_neg"] = cfg["w_real_neg"] * (-(torch.log((1 - s).clamp_min(eps))) * wt).sum() / wt.sum()
        # synthetic positives (tails)
        sel = torch.randint(0, len(data.synth_pos), (cfg["bs_synth"],), device=dev, generator=g)
        _, p = head_probs(m, data.synth_pos[sel])
        s = pos_gate_score(p, torch.ones_like(p), w)
        terms["synth_pos"] = cfg["w_synth_pos"] * -(torch.log(s.clamp_min(eps))).mean()
        # negatives + asymmetric distillation
        kd = 0.0
        for src in NEG_SOURCES:
            if cfg["w_neg"].get(src, 0) <= 0 and (cfg["lambda_kd"] <= 0 or src.startswith("synth")):
                continue
            sel = torch.randint(0, len(data.neg[src]), (cfg["bs_neg"],), device=dev, generator=g)
            logit, p = head_probs(m, data.neg[src][sel])
            s = neg_gate_score(p, torch.ones_like(p), w)
            terms[f"neg_{src}"] = cfg["w_neg"][src] * -(torch.log((1 - s).clamp_min(eps))).mean()
            if cfg["lambda_kd"] > 0 and not src.startswith("synth"):
                l0 = (data.neg_l[src][sel].float() - m.meta["dense"]["out_zp"]) * m.dense_out_scale
                kd = kd + torch.relu(logit - l0).pow(2).mean()
        terms["kd"] = cfg["lambda_kd"] * kd
        terms["l2sp"] = cfg["lambda_sp"] * (((m.dense_weight - w0) / sig0).pow(2).sum()
                                            + ((m.dense_bias - b0) / sig0).pow(2).sum())
        loss = sum(terms.values())
        opt.zero_grad(set_to_none=True)
        loss.backward()
        opt.step()
        with torch.no_grad():
            for e, p_ in zip(ema, params):
                e.mul_(cfg["ema"]).add_(p_.detach(), alpha=1 - cfg["ema"])
        if step % 500 == 0 or step == steps - 1:
            log(f"  f{k} step {step:5d} lr {lr:.2e} loss {float(loss):.4f} " +
                " ".join(f"{n}={float(v):.4f}" for n, v in terms.items()))
    with torch.no_grad():
        m.dense_weight.copy_(ema[0])
        m.dense_bias.copy_(ema[1])
    dw = float(((m.dense_weight - w0) / sig0).pow(2).sum().sqrt())
    log(f"  f{k} done in {time.time() - t0:.0f}s; |dw|/std(w0) = {dw:.3f}; bias {float(b0):.4f} -> "
        f"{float(m.dense_bias):.4f}; train clips {len(idx['used_ids'])}")
    return m, idx["used_ids"]


@torch.no_grad()
def evaluate(m, data: Data, ids: list[str]) -> dict:
    """Exact u8 outputs: dev clips (per offset), dinner_party_eval sessions, held-out segments."""
    dev_u8 = {c: [u8_of(m, s) for s in data.clean_q66[c]] for c in ids}
    dpe = [u8_of(m, s["q66"]) for s in data.dpe["sessions"]]
    held = {s: u8_of(m, d["q66"]) for s, d in data.neg_eval.items()}
    return {"dev_u8": dev_u8, "dpe_u8": dpe, "held_u8": held}


def export_head(m) -> dict:
    sd = m.export_state_dict()
    return {k: v for k, v in sd.items() if k.startswith("dense.")}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--exp", required=True, help="experiment name, or 'stock' for the reference outputs")
    ap.add_argument("--folds", type=int, nargs="+", default=list(FOLDS))
    ap.add_argument("--set", action="append", default=[], help="override key=json, e.g. steps=2000")
    a = ap.parse_args()
    torch.backends.cuda.matmul.allow_tf32 = True
    dev = load_dev_csv(ROOT / "dev_clips.csv")
    spec = ROOT / "stock_spec.npz"
    out = ROOT / "work" / "head_exp" / a.exp
    out.mkdir(parents=True, exist_ok=True)
    logf = open(out / "train.log", "a")

    def log(s):
        print(s, flush=True)
        logf.write(s + "\n")
        logf.flush()

    data = Data(dev)
    res = {"exp": a.exp, "offsets": data.offsets, "dpe_sessions": [(s["shard"], s["index"]) for s in data.dpe["sessions"]],
           "dpe_hours": data.dpe["hours"], "held_kind": {s: d["kind"] for s, d in data.neg_eval.items()}, "folds": {}}
    if a.exp == "stock":
        m = make_model(spec, "fixed", data.device)
        r = evaluate(m, data, sorted(dev["id"]))
        # the stock head on clean features must reproduce LiteRT's cached outputs exactly
        diff = sum(int((r["dev_u8"][c][j] != data.clean_u8[c][j]).sum()) for c in dev["id"] for j in range(len(data.offsets)))
        log(f"stock head vs LiteRT cache: {diff} u8 diffs")
        assert diff == 0
        res["folds"]["all"] = r
    else:
        cfg = config(a.exp, {kv.split("=", 1)[0]: json.loads(kv.split("=", 1)[1]) for kv in a.set})
        (out / "config.json").write_text(json.dumps(cfg, indent=2))
        log(f"== {a.exp}: {json.dumps(cfg)}")
        for k in a.folds:
            m, used = train_fold(data, cfg, k, spec, log)
            ev = fold_eval_ids(dev, k)
            assert not set(ev) & set(used)
            r = evaluate(m, data, ev)
            r["train_ids"] = used
            res["folds"][k] = r
            (out / f"f{k}").mkdir(exist_ok=True)
            np.savez(out / f"f{k}" / "head.npz", **export_head(m))
    with open(out / "eval.pkl", "wb") as fh:
        pickle.dump(res, fh)
    log(f"-> {out}")


if __name__ == "__main__":
    main()
