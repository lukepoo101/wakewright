"""Write a training config for one track C run.

python make_config.py NAME [--real none|pos|posneg] [--exclude-fold K] [--aug std|light]
       [--real-weight 2.0] [--neg-weight 1.5] [--neg-penalty 3.0] [--steps 20000]
-> $TC_ROOT/runs/NAME/training.yaml (train_dir $TC_ROOT/runs/NAME/model; TC_ROOT defaults to
the working directory)

Feature sets and weights (each batch item draws a set with probability ~ sampling_weight):
  synth_pos 2.0 (truth), synth_neg or synth_negall (sound-alikes) 1.0, kahrendt speech 10 (--speech-weight) / dinner_party 10 /
  no_speech 5 (random windows), dinner_party_eval 0 (split; ambient validation and test only),
  real_<aug>/pos_f<k> (truth, total weight --real-weight split over the folds used),
  real_<aug>/neg_f<k> and negfull_f<k> (total --neg-weight, penalty --neg-penalty).
Fold --exclude-fold is left out of training (cross-validation); holdout clips are never copied
to the training machine.
"""
import argparse
import os
from pathlib import Path

import yaml

D = Path(os.environ.get("TC_ROOT", ".")).resolve()
F = D / "data/features"
NEG = D / "data/negative_datasets"


def fs(path, truth, w, pen=1.0, trunc="truncate_start"):
    return {"features_dir": str(path), "sampling_weight": float(w), "penalty_weight": float(pen),
            "truth": truth, "truncation_strategy": trunc, "type": "mmap"}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("name")
    ap.add_argument("--real", default="none", choices=["none", "pos", "posneg"])
    ap.add_argument("--exclude-fold", type=int, default=None)
    ap.add_argument("--aug", default="std")
    ap.add_argument("--real-weight", type=float, default=2.0)
    ap.add_argument("--neg-weight", type=float, default=1.5)
    ap.add_argument("--neg-penalty", type=float, default=3.0)
    ap.add_argument("--adv-weight", type=float, default=1.0)
    ap.add_argument("--speech-weight", type=float, default=10.0)
    ap.add_argument("--adv-set", default="synth_neg", choices=["synth_neg", "synth_negall"])
    ap.add_argument("--steps", type=int, default=20000)
    ap.add_argument("--no-specaug", action="store_true")
    a = ap.parse_args()
    feats = [fs(F / "synth_pos", True, 2.0), fs(F / a.adv_set, False, a.adv_weight),
             fs(NEG / "speech", False, a.speech_weight, trunc="random"),
             fs(NEG / "dinner_party", False, 10, trunc="random"),
             fs(NEG / "no_speech", False, 5, trunc="random"),
             fs(NEG / "dinner_party_eval", False, 0, trunc="split")]
    folds = [k for k in range(4) if k != a.exclude_fold]
    if a.real in ("pos", "posneg"):
        for k in folds:
            feats.append(fs(F / f"real_{a.aug}/pos_f{k}", True, a.real_weight / len(folds)))
    if a.real == "posneg":
        for k in folds:
            feats.append(fs(F / f"real_{a.aug}/neg_f{k}", False, a.neg_weight / len(folds) / 2, a.neg_penalty))
            feats.append(fs(F / f"real_{a.aug}/negfull_f{k}", False, a.neg_weight / len(folds) / 2,
                            a.neg_penalty, trunc="random"))
    m = 0 if a.no_specaug else 1
    cfg = {"window_step_ms": 10, "train_dir": str(D / "runs" / a.name / "model"), "features": feats,
           "training_steps": [a.steps], "positive_class_weight": [1], "negative_class_weight": [20],
           "learning_rates": [0.001], "batch_size": 128,
           "time_mask_max_size": [5 * m], "time_mask_count": [2 * m],
           "freq_mask_max_size": [5 * m], "freq_mask_count": [2 * m],
           "eval_step_interval": 1000, "clip_duration_ms": 1500, "target_minimization": 0.9,
           "minimization_metric": None, "maximization_metric": "average_viable_recall"}
    out = D / "runs" / a.name
    out.mkdir(parents=True, exist_ok=True)
    (out / "training.yaml").write_text(yaml.safe_dump(cfg, sort_keys=False))
    (out / "args.txt").write_text(" ".join(f"{k}={v}" for k, v in vars(a).items()) + "\n")
    print(out / "training.yaml")


if __name__ == "__main__":
    main()
