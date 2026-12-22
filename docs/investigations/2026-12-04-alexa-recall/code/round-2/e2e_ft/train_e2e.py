"""End-to-end fixed-scale QAT fine-tuning of stock alexa.tflite (GPU, torch).

All 18 trainable tensors of StockMixedNetQAT(spec, weight_scale_mode="dynamic") are trained
(10 weights + 8 biases; conv1/dw1 biases share a zero buffer in the FlatBuffer and stay 0):
the forward pass equals LiteRT's int8 output bit-for-bit, gradients use the STE, and the
trained weights are patched in place into the stock alexa.tflite (patch_models.py).

Data (prep_data.py, $R2_PC_ROOT/work/e2e_ft/data): whole 3 s dev clips (clean at the three
eval offsets + augmented copies), whole synthetic positives, and 180-frame Role-1 negative
windows (random + stock-mined, with stock's logits). A fold-k model sees only dev clips with
fold != k (asserted by head_exp.common.real_rows_for_fold).

Loss (each term a weighted batch mean):
- real positives: BCE(s, pos_target), s = max_t min(m_t, m_t+1), m = sliding mean of
  sigmoid(logit) over w inferences (the tablet's 2-mean gate); near_miss and playback clips
  weigh hard_w;
- synthetic positives: the same gate MIL;
- real judged-no clips (fold-isolated): -log(1 - max_t m_t), weight w_real_neg;
- Role-1 negative windows (last 12 full-context outputs): -log(1 - max_t m_t) per source,
  plus asymmetric distillation relu(logit - logit_stock)^2 per source (kd);
- L2-SP: lambda_sp * sum over the 18 tensors of sum(((theta - theta_stock) / std(theta_stock))^2);
- SpecAugment (one time + one frequency mask) on spec_p of the positive sequences.
Schedule (fixed; nothing is selected on the scored fold): AdamW (no weight decay), conv1
at conv1_lr_mult x the base LR, grad-norm clip, linear warm-up + cosine decay, EMA.
Stage 1 -> load EMA -> mine new Role-1 hard negatives with the Stage-1 model -> Stage 2 ->
export the final EMA weights.

Outputs ($R2_PC_ROOT/work/e2e_ft/runs/<exp>/s<seed>/f<k>/): state.npz (float weights and
biases), state_stage1.npz, train_meta.json (excluded fold, training clip ids + sha256,
config, mined entries), eval.pkl (exact u8 on fold-k clean clips, dinner_party_eval
sessions and held-out Role-1 windows, for the candidate and for stock).

  PYTHONPATH=round-2 python -m e2e_ft.train_e2e --exp E1_bal --seed 1 --folds 0 1 2 3
"""

from __future__ import annotations

import argparse
import copy
import json
import math
import pickle
import time
from pathlib import Path

import numpy as np

from head_exp.common import FOLDS, fold_eval_ids, load_dev_csv, neg_gate_score, pos_gate_score, real_rows_for_fold

from .common import E2E_DIR, N_VALID, PC_ROOT, ROLE1_SOURCES, ids_sha256

DATA_DIR = E2E_DIR / "data"
RUNS = E2E_DIR / "runs"
ALL_FOLDS = -1  # train on every dev fold (deployment-style model; not scorable on dev)
LAYERS = ("conv1", "dw1", "pw1", "dw2", "pw2", "dw3", "pw3", "dw4", "pw4", "dense")

BASE = dict(
    w=5, pos_target=0.98, hard_w=2.0, spec_p=0.3, spec_t=8, spec_f=4,
    steps1=3000, lr1=2e-4, lr1_min=1e-5, steps2=1500, lr2=6e-5, lr2_min=5e-6, warmup=100,
    ema=0.995, clip=1.0, conv1_lr_mult=0.3, lambda_sp=1e-4,
    bs_real_pos=48, bs_real_neg=48, bs_synth=64, p_clean=0.25,
    bs_neg={"speech": 128, "dinner_party": 128, "no_speech": 96, "synth_neg": 64},
    mix1={"random": 0.5, "mined": 0.5}, mix2={"random": 0.35, "mined": 0.3, "mined2": 0.35},
    w_real_pos=1.0, w_real_neg=0.5, w_synth_pos=0.5,
    w_neg={"speech": 1.0, "dinner_party": 1.0, "no_speech": 1.0, "synth_neg": 0.5},
    kd={"speech": 2.0, "dinner_party": 0.3, "no_speech": 0.3, "synth_neg": 0.0},
    mine_n={"speech": 20000, "dinner_party": 20000, "no_speech": 20000}, mine_sub=1.0,
    # E5 (review blocker B1): positives get no credit before the tablet gate's 33-inference
    # warm-up, Role-1 negatives and their distillation cover every output (cold start included),
    # and lp_p of the Role-1 windows get the Office 3.4 kHz low-pass mapping. E1-E4 ran with the
    # defaults below (positives from t = 0, negatives on the last 12 outputs only, no low-pass).
    pos_min_t=0, neg_all_frames=False, lp_p=0.0,
)
EXPERIMENTS: dict[str, dict] = {
    "E1_bal": {},
    # tighter anchor, stronger speech KD, heavier TV/music negatives
    "E2_tight": dict(lambda_sp=4e-4, kd={"speech": 5.0, "dinner_party": 0.5, "no_speech": 0.5, "synth_neg": 0.0},
                     w_neg={"speech": 1.0, "dinner_party": 2.0, "no_speech": 2.0, "synth_neg": 0.5}),
}
# E4: E1 with positives weighted up (recall ceiling and higher operating cutoffs, after Step A
# showed E1/E2 settling at cutoffs 0.35-0.50)
EXPERIMENTS["E4_pos2"] = dict(EXPERIMENTS["E1_bal"], w_real_pos=2.0, w_synth_pos=1.0)
# E3: control without real household negatives, on the Step-A winner (E4)
EXPERIMENTS["E3_pos_only"] = dict(EXPERIMENTS["E4_pos2"], w_real_neg=0.0)
# E5: E4 with review blocker B1 fixed, LP-matched Role-1 negatives and a softer positive target
EXPERIMENTS["E5_clean"] = dict(EXPERIMENTS["E4_pos2"], pos_min_t=33, neg_all_frames=True, lp_p=0.25, pos_target=0.97)
# E6 (ablation after E5 lost fold-0 recall): the B1 fix alone (no low-pass negatives, target 0.98)
EXPERIMENTS["E6_b1only"] = dict(EXPERIMENTS["E4_pos2"], pos_min_t=33, neg_all_frames=True)
# E7 (ablation): positives get no credit before t = 33; Role-1 negatives as in E4 (last 12 outputs)
EXPERIMENTS["E7_posmask"] = dict(EXPERIMENTS["E4_pos2"], pos_min_t=33)
EXPERIMENTS["smoke"] = dict(steps1=60, steps2=30, warmup=10, mine_n={"speech": 500, "dinner_party": 500, "no_speech": 500},
                            mine_sub=0.02)


def config(exp: str, overrides: dict | None = None) -> dict:
    base = exp.split("+")[0]
    c = copy.deepcopy(BASE) | copy.deepcopy(EXPERIMENTS[base])
    for k, v in (overrides or {}).items():
        if isinstance(v, dict) and isinstance(c.get(k), dict):
            c[k] = c[k] | v
        else:
            c[k] = v
    c["exp"] = exp
    return c


# ============================================================================ data


def _pad_seqs(seqs: list[np.ndarray], zp: int):
    T = max(len(s) for s in seqs)
    x = np.full((len(seqs), T, 40), zp, np.int8)
    n = np.zeros(len(seqs), np.int64)
    for i, s in enumerate(seqs):
        x[i, : len(s)] = s
        n[i] = len(s) // 3
    return x, n


class Data:
    """Training/eval tensors. Real sequences and pools are int8 on `device`."""

    def __init__(self, device: str = "cuda", pool_device: str | None = None, data_dir: Path = DATA_DIR,
                 dev_csv: Path = PC_ROOT / "dev_clips.csv", spec_path: Path = PC_ROOT / "stock_spec.npz",
                 load_eval: bool = True):
        import torch

        from stock_qat.flatbuf import StockSpec

        self.device, self.pool_device = device, pool_device or device
        self.spec_path = spec_path
        spec = StockSpec.load(spec_path)
        self.zp = int(spec.input_zp)
        self.dev = load_dev_csv(dev_csv)
        self.label_of = dict(zip(self.dev["id"], self.dev["label"]))
        with open(data_dir / "real.pkl", "rb") as fh:
            r = pickle.load(fh)
        assert set(r["ids"]) <= set(self.dev["id"]), "real sequences of non-dev clips"
        self.real_ids = list(r["ids"])
        self.real_aug = np.asarray([k == "aug" for k in r["kind"]])
        self.real_offset = np.asarray([c if k == "clean" else -1 for k, c in zip(r["kind"], r["copy"])])
        x, n = _pad_seqs(r["q"], self.zp)
        self.real_x = torch.from_numpy(x).to(device)
        self.real_n = torch.from_numpy(n).to(device)
        self.n_real = len(n)
        pools = data_dir / "pools"
        self.synth_pos = torch.from_numpy(np.load(pools / "synth_pos.q.npy")).to(self.pool_device)
        self.neg: dict[str, dict] = {}
        self.mined_entries: dict[str, np.ndarray] = {}
        for s in ROLE1_SOURCES:
            self.neg[s] = {}
            for kind in ("random", "mined"):
                q = np.load(pools / f"{s}.{kind}.q.npy")
                lg = np.load(pools / f"{s}.{kind}.stock_logit.npy")
                self.neg[s][kind] = (torch.from_numpy(q).to(self.pool_device),
                                     torch.from_numpy(lg.astype(np.float32)).to(self.pool_device))
            self.mined_entries[s] = np.load(pools / f"{s}.mined.entry.npy")
        self.held = {}
        self.dpe = None
        if load_eval:
            for s in ROLE1_SOURCES:
                self.held[s] = {"q": np.load(pools / f"{s}.held.q.npy"), "kind": np.load(pools / f"{s}.held.kind.npy")}
            with open(data_dir / "dpe.pkl", "rb") as fh:
                self.dpe = pickle.load(fh)
        lp = data_dir / "lp3400_table.npy"  # prep_data.py lp_table: full-band int8 -> 3.4 kHz low-passed int8
        self.lp_table = torch.from_numpy(np.load(lp).astype(np.int64)).to(device) if lp.exists() else None
        meta = data_dir / "pools_meta.json"
        self.pools_meta = json.loads(meta.read_text()) if meta.exists() else {}

    def add_mined2(self, mined: dict) -> None:
        import torch

        for s, d in mined.items():
            self.neg[s]["mined2"] = (torch.from_numpy(d["q"]).to(self.pool_device),
                                     torch.from_numpy(d["stock_logit"].astype(np.float32)).to(self.pool_device))

    def drop_mined2(self) -> None:
        for s in self.neg:
            self.neg[s].pop("mined2", None)

    def fold_rows(self, k: int) -> dict:
        """Rows a fold-k model may train on (fold != k). k == ALL_FOLDS trains on every dev clip:
        that model is never scored on dev clips (Role-3 / slider checks only)."""
        if k == ALL_FOLDS:
            out = {lab: np.asarray([i for i, c in enumerate(self.real_ids) if self.label_of[c] == lab], np.int64)
                   for lab in ("yes", "no")}
            out["used_ids"] = sorted(set(self.real_ids))
            return out
        return real_rows_for_fold(self.real_ids, self.real_aug, self.dev, k, use_aug=True)


# ============================================================================ model / loss pieces


def make_model(spec_path: Path, device: str):
    from stock_qat.qat_model import StockMixedNetQAT

    return StockMixedNetQAT(spec_path, weight_scale_mode="dynamic").to(device)


def trainable(m) -> dict:
    return {n: p for n, p in m.named_parameters()}


def out_mask(n, T: int, min_t: int = 0):
    """[B, T] mask of real outputs (t < n) at or after min_t (the gate's warm-up)."""
    import torch

    t = torch.arange(T, device=n.device)[None, :]
    return ((t < n[:, None]) & (t >= min_t)).float()


def lp_map(x, table):
    """int8 inputs [B, T, 40] -> their 3.4 kHz low-passed counterparts via a per-channel table."""
    import torch

    idx = (x.long() + 128).clamp(0, 255)
    ch = torch.arange(40, device=x.device).expand_as(idx)
    return table[ch, idx].to(x.dtype)


def spec_augment(x, p: float, max_t: int, max_f: int, zp: int, g):
    """One time mask and one frequency mask (set to the input zero point = feature 0.0) on a
    fraction p of int8 sequences [B, T, 40]."""
    import torch

    if p <= 0:
        return x
    B, T, F_ = x.shape
    dev = x.device
    on = torch.rand(B, device=dev, generator=g) < p
    tw = torch.randint(0, max_t + 1, (B,), device=dev, generator=g) * on
    fw = torch.randint(0, max_f + 1, (B,), device=dev, generator=g) * on
    t0 = (torch.rand(B, device=dev, generator=g) * (T - tw).clamp_min(1)).long()
    f0 = (torch.rand(B, device=dev, generator=g) * (F_ - fw).clamp_min(1)).long()
    tt = torch.arange(T, device=dev)[None, :]
    ff = torch.arange(F_, device=dev)[None, :]
    mt = (tt >= t0[:, None]) & (tt < (t0 + tw)[:, None])
    mf = (ff >= f0[:, None]) & (ff < (f0 + fw)[:, None])
    m = mt[:, :, None] | mf[:, None, :]
    return torch.where(m, torch.full_like(x, zp), x)


def bce_pos(s, target: float, eps: float = 1e-6):
    import torch

    s = s.clamp(eps, 1 - eps)
    return -(target * torch.log(s) + (1 - target) * torch.log(1 - s))


def bce_neg(s, eps: float = 1e-6):
    import torch

    return -torch.log((1 - s).clamp_min(eps))


def neg_window_losses(logit, l0, w: int, all_frames: bool):
    """Per-window gate BCE -log(1 - max_t m_t) and asymmetric distillation
    mean_t relu(logit - logit_stock)^2 on Role-1 windows [B, 60]: over every output (E5) or only
    the last 12 full-context outputs (E1-E4)."""
    import torch

    if not all_frames:
        logit, l0 = logit[:, -N_VALID:], l0[:, -N_VALID:]
    p = torch.sigmoid(logit)
    s = neg_gate_score(p, torch.ones_like(p), w)
    return bce_neg(s), torch.relu(logit - l0).pow(2).mean(1)


class Anchor:
    """L2-SP to stock: sum over tensors of sum(((theta - theta0) / std(theta0))^2)."""

    def __init__(self, m):
        self.theta0, self.sig = {}, {}
        for n, p in trainable(m).items():
            t0 = p.detach().clone()
            self.theta0[n] = t0
            ref = t0 if t0.numel() > 1 else m.dense_weight.detach()
            self.sig[n] = float(ref.std().clamp_min(1e-8))

    def penalty(self, m):
        return sum((((p - self.theta0[n]) / self.sig[n]) ** 2).sum() for n, p in trainable(m).items())

    def drift(self, m) -> dict:
        """RMS change per tensor in units of the stock tensor's std."""
        import torch

        with torch.no_grad():
            return {n: float((((p - self.theta0[n]) / self.sig[n]) ** 2).mean().sqrt()) for n, p in trainable(m).items()}


# ============================================================================ training


class Trainer:
    def __init__(self, data: Data, cfg: dict, k: int, seed: int, log=print):
        import torch

        self.data, self.cfg, self.k, self.seed, self.log = data, cfg, k, seed, log
        dev = data.device
        torch.manual_seed(seed * 1000 + k)
        self.g = torch.Generator(device=dev).manual_seed(seed * 1000 + k)
        self.gp = torch.Generator(device=data.pool_device).manual_seed(seed * 1000 + k + 7)
        self.np_rng = np.random.default_rng(seed * 1000 + k)
        self.m = make_model(data.spec_path, dev)
        self.anchor = Anchor(self.m)
        idx = data.fold_rows(k)
        self.used_ids = idx["used_ids"]
        d = data.dev
        hard = set(d["id"][((d["subset"] == "near_miss") | d["is_playback"]) & (d["label"] == "yes")].tolist())
        self.pools = {}
        for lab in ("yes", "no"):
            rows = idx[lab]
            aug = data.real_aug[rows]
            pr = np.where(aug, (1 - cfg["p_clean"]) / max(aug.sum(), 1), cfg["p_clean"] / max((~aug).sum(), 1))
            wt = np.array([cfg["hard_w"] if (lab == "yes" and data.real_ids[i] in hard) else 1.0 for i in rows])
            self.pools[lab] = (torch.as_tensor(rows, device=dev), torch.tensor(pr / pr.sum(), device=dev),
                               torch.tensor(wt, device=dev, dtype=torch.float32))
        self.history: list[dict] = []

    def _real(self, lab: str, bs: int):
        import torch

        rows, pr, wt = self.pools[lab]
        sel = torch.multinomial(pr, bs, replacement=True, generator=self.g)
        r = rows[sel]
        n = self.data.real_n[r]
        T = int(n.max()) * 3
        return self.data.real_x[r, :T], n, wt[sel]

    def _neg_batch(self, mix: dict):
        """Concatenated negative windows from every source: (x [B, 180, 40], stock logits
        [B, 60], source index per row)."""
        import torch

        xs, ls, src = [], [], []
        for si, (s, bs) in enumerate(self.cfg["bs_neg"].items()):
            if bs <= 0:
                continue
            kinds = [kk for kk in mix if kk in self.data.neg[s] and mix[kk] > 0]
            w = np.array([mix[kk] for kk in kinds], float)
            counts = self.np_rng.multinomial(bs, w / w.sum())
            for kk, c in zip(kinds, counts):
                if c == 0:
                    continue
                q, lg = self.data.neg[s][kk]
                sel = torch.randint(0, len(q), (int(c),), device=self.data.pool_device, generator=self.gp)
                xs.append(q[sel])
                ls.append(lg[sel])
                src += [si] * int(c)
        dev = self.data.device
        return (torch.cat(xs).to(dev, non_blocking=True), torch.cat(ls).to(dev, non_blocking=True),
                torch.as_tensor(src, device=dev))

    def step_loss(self, mix: dict) -> tuple:
        import torch

        cfg, m, w, zp = self.cfg, self.m, self.cfg["w"], self.data.zp
        terms = {}
        # real positives (whole clips, gate MIL)
        x, n, wt = self._real("yes", cfg["bs_real_pos"])
        x = spec_augment(x, cfg["spec_p"], cfg["spec_t"], cfg["spec_f"], zp, self.g)
        logit = m(x, return_logits=True)
        p = torch.sigmoid(logit)
        s = pos_gate_score(p, out_mask(n, p.shape[1], cfg["pos_min_t"]), w)
        terms["real_pos"] = cfg["w_real_pos"] * (bce_pos(s, cfg["pos_target"]) * wt).sum() / wt.sum()
        if cfg["w_real_neg"] > 0:
            x, n, wt = self._real("no", cfg["bs_real_neg"])
            p = torch.sigmoid(m(x, return_logits=True))
            s = neg_gate_score(p, out_mask(n, p.shape[1]), w)
            terms["real_neg"] = cfg["w_real_neg"] * (bce_neg(s) * wt).sum() / wt.sum()
        # synthetic positives (whole clips)
        if cfg["w_synth_pos"] > 0 and cfg["bs_synth"] > 0:
            sp = self.data.synth_pos
            sel = torch.randint(0, len(sp), (cfg["bs_synth"],), device=self.data.pool_device, generator=self.gp)
            x = spec_augment(sp[sel].to(self.data.device), cfg["spec_p"], cfg["spec_t"], cfg["spec_f"], zp, self.g)
            p = torch.sigmoid(m(x, return_logits=True))
            s = pos_gate_score(p, out_mask(torch.full((len(p),), p.shape[1], device=p.device), p.shape[1],
                                           cfg["pos_min_t"]), w)
            terms["synth_pos"] = cfg["w_synth_pos"] * bce_pos(s, cfg["pos_target"]).mean()
        # Role-1 negative windows: gate BCE + asymmetric distillation (all outputs, or the last 12)
        x, l0, src = self._neg_batch(mix)
        if cfg["lp_p"] > 0:
            if self.data.lp_table is None:
                raise FileNotFoundError("lp_p > 0 needs data/lp3400_table.npy (prep_data.py lp_table)")
            sel = torch.rand(len(x), device=x.device, generator=self.g) < cfg["lp_p"]
            x = torch.where(sel[:, None, None], lp_map(x, self.data.lp_table), x)
        bn, kd = neg_window_losses(m(x, return_logits=True), l0, w, cfg["neg_all_frames"])
        for si, name in enumerate(cfg["bs_neg"]):
            sel = src == si
            if not bool(sel.any()):
                continue
            terms[f"neg_{name}"] = cfg["w_neg"].get(name, 0.0) * bn[sel].mean()
            if cfg["kd"].get(name, 0.0) > 0:
                terms[f"kd_{name}"] = cfg["kd"][name] * kd[sel].mean()
        terms["l2sp"] = cfg["lambda_sp"] * self.anchor.penalty(m)
        return sum(terms.values()), terms

    def run_stage(self, stage: int) -> None:
        import torch

        cfg, m = self.cfg, self.m
        steps, lr0, lr_min = cfg[f"steps{stage}"], cfg[f"lr{stage}"], cfg[f"lr{stage}_min"]
        mix = cfg[f"mix{stage}"]
        params = trainable(m)
        groups = [{"params": [p], "name": n, "mult": cfg["conv1_lr_mult"] if n.startswith("conv1") else 1.0}
                  for n, p in params.items()]
        opt = torch.optim.AdamW(groups, lr=lr0, weight_decay=0.0)
        ema = {n: p.detach().clone() for n, p in params.items()}
        t0 = time.time()
        for step in range(steps):
            warm = min(1.0, (step + 1) / cfg["warmup"])
            lr = lr_min + (lr0 - lr_min) * 0.5 * (1 + math.cos(math.pi * step / max(steps - 1, 1)))
            lr *= warm
            for pg in opt.param_groups:
                pg["lr"] = lr * pg["mult"]
            loss, terms = self.step_loss(mix)
            opt.zero_grad(set_to_none=True)
            loss.backward()
            gn = torch.nn.utils.clip_grad_norm_(list(params.values()), cfg["clip"])
            if not torch.isfinite(gn):
                raise FloatingPointError(f"f{self.k} stage {stage} step {step}: non-finite gradient")
            opt.step()
            with torch.no_grad():
                for n, p in params.items():
                    ema[n].mul_(cfg["ema"]).add_(p.detach(), alpha=1 - cfg["ema"])
            if step % 250 == 0 or step == steps - 1:
                rec = {"stage": stage, "step": step, "lr": lr, "loss": float(loss.detach()), "grad_norm": float(gn),
                       **{kk: float(v.detach()) for kk, v in terms.items()}}
                if step % 1000 == 0 or step == steps - 1:
                    rec["layer_grad"] = {n: float(p.grad.norm()) for n, p in params.items() if p.grad is not None}
                self.history.append(rec)
                el = time.time() - t0
                self.log(f"  f{self.k} s{stage} {step:5d}/{steps} lr {lr:.1e} loss {float(loss.detach()):.4f} |g| {float(gn):.3f} "
                         + " ".join(f"{kk}={float(v.detach()):.4f}" for kk, v in terms.items()) + f" ({el:.0f}s)")
        with torch.no_grad():
            for n, p in params.items():
                p.copy_(ema[n])
        self.log(f"  f{self.k} stage {stage} done in {time.time() - t0:.0f}s; drift "
                 + " ".join(f"{n.split('_')[0]}{'.b' if n.endswith('bias') else ''}={v:.3f}"
                            for n, v in self.anchor.drift(m).items()))


def float_state(m) -> dict:
    """Float32 weights/biases in flatbuf/torch layout (loadable with load_numpy_state_dict)."""
    sd = m.export_state_dict()
    return {k: v for k, v in sd.items() if not k.endswith("weight_scale")}


def train_fold(data: Data, cfg: dict, k: int, seed: int, out: Path, log=print) -> Trainer:
    import torch

    from .prep_data import load_spec_io, mine_hard_negatives

    out.mkdir(parents=True, exist_ok=True)
    tr = Trainer(data, cfg, k, seed, log)
    if k != ALL_FOLDS:
        ev = set(fold_eval_ids(data.dev, k))
        assert not ev & set(tr.used_ids), "fold leak"
    t0 = time.time()
    tr.run_stage(1)
    np.savez(out / "state_stage1.npz", **float_state(tr.m))
    mined_meta = {}
    if cfg["steps2"] > 0:
        tr.m.eval()
        s_in, zp = load_spec_io()
        stock = make_model(data.spec_path, data.device).eval()
        mined = mine_hard_negatives(tr.m, stock, cfg["mine_n"], exclude=data.mined_entries, sub=cfg["mine_sub"],
                                    seed=seed * 100 + k, s_in=s_in, zp=zp, log=log)
        del stock
        data.add_mined2(mined)
        mined_meta = {s: {"n": len(d["entry"]), "entries_sha256": ids_sha256(map(str, d["entry"].tolist())),
                          "peak_min": float(d["peak"].min()) if len(d["peak"]) else None,
                          "peak_max": float(d["peak"].max()) if len(d["peak"]) else None}
                      for s, d in mined.items()}
        tr.run_stage(2)
        data.drop_mined2()
        torch.cuda.empty_cache()
    state = float_state(tr.m)
    for n in tr.m.zero_bias_layers:
        assert not np.asarray(state[f"{n}.bias"]).any(), f"{n}.bias must stay zero"
    np.savez(out / "state.npz", **state)
    meta = {
        "exp": cfg["exp"], "seed": seed, "excluded_fold": None if k == ALL_FOLDS else k,
        "trained_on_folds": [f for f in FOLDS if f != k],
        "n_train_clips": len(tr.used_ids), "train_ids": tr.used_ids, "train_ids_sha256": ids_sha256(tr.used_ids),
        "config": cfg, "pools_meta": data.pools_meta, "stage2_mined": mined_meta,
        "drift": tr.anchor.drift(tr.m), "history": tr.history, "train_seconds": time.time() - t0,
    }
    (out / "train_meta.json").write_text(json.dumps(meta, indent=1))
    return tr


# ============================================================================ evaluation outputs


def u8_of(m, x, n=None, bs: int = 256) -> list[np.ndarray]:
    """Exact deployed uint8 outputs for int8 sequences x [N, T, 40] (torch, any device),
    trimmed to n[i] inferences."""
    import torch

    out = []
    with torch.no_grad():
        for b in range(0, len(x), bs):
            p = m(x[b:b + bs].to(m.dense_weight.device), return_logits=False)
            u = torch.round(p * 255).to(torch.uint8).cpu().numpy()
            for i in range(len(u)):
                out.append(u[i] if n is None else u[i, : int(n[b + i])])
    return out


def evaluate(m, data: Data, k: int | None) -> dict:
    """Exact u8: clean dev clips of fold k (all dev clips if k is None) at the three offsets,
    dinner_party_eval sessions (cold start each) and held-out Role-1 windows."""
    import torch

    ids = sorted(data.dev["id"]) if k is None else fold_eval_ids(data.dev, k)
    want = set(ids)
    rows = [i for i, c in enumerate(data.real_ids) if c in want and not data.real_aug[i]]
    u = u8_of(m, data.real_x[rows], data.real_n[rows].cpu().numpy())
    dev_u8: dict[str, dict] = {}
    for i, r in enumerate(rows):
        dev_u8.setdefault(data.real_ids[r], {})[int(data.real_offset[r])] = u[i]
    dev_u8 = {c: [d[o] for o in sorted(d)] for c, d in dev_u8.items()}
    dpe = []
    if data.dpe is not None:
        with torch.no_grad():
            for s in data.dpe["sessions"]:
                dpe.append(u8_of(m, torch.from_numpy(s["q"][None]))[0])
    held = {s: np.stack(u8_of(m, torch.from_numpy(d["q"])))[:, -N_VALID:] for s, d in data.held.items()}
    return {"ids": ids, "dev_u8": dev_u8, "dpe_u8": dpe, "held_u8": held}


def main() -> None:
    import torch

    ap = argparse.ArgumentParser()
    ap.add_argument("--exp", required=True)
    ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--folds", type=int, nargs="+", default=list(FOLDS), help="-1 = all dev folds")
    ap.add_argument("--set", action="append", default=[], help="override key=json")
    ap.add_argument("--pool-device", default=None)
    ap.add_argument("--no-eval", action="store_true")
    a = ap.parse_args()
    torch.backends.cuda.matmul.allow_tf32 = True
    torch.backends.cudnn.allow_tf32 = True
    cfg = config(a.exp, {kv.split("=", 1)[0]: json.loads(kv.split("=", 1)[1]) for kv in a.set})
    root = RUNS / a.exp / f"s{a.seed}"
    root.mkdir(parents=True, exist_ok=True)
    (root / "config.json").write_text(json.dumps(cfg, indent=2))
    logf = open(root / "train.log", "a")

    def log(s):
        print(s, flush=True)
        logf.write(s + "\n")
        logf.flush()

    log(f"== {a.exp} seed {a.seed} folds {a.folds}: {json.dumps(cfg)}")
    data = Data(pool_device=a.pool_device, load_eval=not a.no_eval)
    stock = make_model(data.spec_path, data.device).eval()
    for k in a.folds:
        out = root / (f"f{k}" if k != ALL_FOLDS else "fall")
        tr = train_fold(data, cfg, k, a.seed, out, log)
        if not a.no_eval and k != ALL_FOLDS:
            tr.m.eval()
            ev = evaluate(tr.m, data, k)
            ev_stock = evaluate(stock, data, k)
            with open(out / "eval.pkl", "wb") as fh:
                pickle.dump({"cand": ev, "stock": ev_stock}, fh, protocol=5)
        del tr
        torch.cuda.empty_cache()
    log(f"-> {root}")


if __name__ == "__main__":
    main()
