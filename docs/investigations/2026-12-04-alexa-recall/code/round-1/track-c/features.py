"""Feature sets for track C (microWakeWord spectrograms in RaggedMmap, uint16 like the
kahrendt negative sets; the trainer rescales uint16 by 0.0390625).

  python features.py synth                 # synthetic positives and sound-alike negatives
  python features.py synth_negall          # sound-alikes without the stock-accept filter -> synth_negall
  python features.py real --aug std|light  # real dev clips, one set per fold and kind

Paths are under $TC_ROOT/data (TC_ROOT defaults to the working directory).

Synthetic: features/synth_{pos,neg}/{training,validation,testing}/shardNN_mmap
  split by file hash 90/5/5; training/validation slide 10 frames, testing slide 1.
Real:      features/real_<aug>/{pos,neg,negfull}_f<k>/training/shardNN_mmap
  pos/neg = clips cut at the stock model's peak (prep_real.py), COPIES augmented copies, slide 10;
  negfull = whole 3 s judged-no clips, COPIES copies, slide 1 (trainer takes random windows).
Backgrounds: AudioSet balanced-train subset (16 kHz) only; FMA xsmall / LibriSpeech dev-clean /
ESC-50 are excluded (phase 1 uses them for false-accept streams). RIRs: MIT.
Idempotent per set: a finished set has a .done marker.
"""
import argparse
import hashlib
import os
import random
import shutil
import sys
from math import gcd
from multiprocessing import get_context
from pathlib import Path

import numpy as np

D = Path(os.environ.get("TC_ROOT", ".")) / "data"
FEAT = D / "features"
BG = [str(D / "bg/audioset_16k")]
RIR = [str(D / "dl/mit_rirs")]
SCALE = 0.0390625
COPIES = 3

AUG = {
    # wakesmith's adjustment of the upstream notebook settings (more EQ/pitch/colour, gain sweep,
    # background up to 15 dB under the clip); quiet after the word 0.10-0.21 s. Only these
    # numeric settings were adopted; no wakesmith code is used here.
    "synth": dict(
        augmentation_duration_s=3.2,
        augmentation_probabilities={"SevenBandParametricEQ": 0.15, "TanhDistortion": 0.1,
                                    "PitchShift": 0.15, "BandStopFilter": 0.1, "AddColorNoise": 0.15,
                                    "AddBackgroundNoise": 0.75, "Gain": 1.0, "GainTransition": 0.2,
                                    "RIR": 0.5},
        background_min_snr_db=-5, background_max_snr_db=15, min_jitter_s=0.10, max_jitter_s=0.21),
    # real clips already end ~at the stock model's firing point, so almost no extra tail
    "std": dict(
        augmentation_duration_s=3.2,
        augmentation_probabilities={"SevenBandParametricEQ": 0.15, "TanhDistortion": 0.1,
                                    "PitchShift": 0.15, "BandStopFilter": 0.1, "AddColorNoise": 0.15,
                                    "AddBackgroundNoise": 0.75, "Gain": 1.0, "GainTransition": 0.2,
                                    "RIR": 0.5},
        background_min_snr_db=-5, background_max_snr_db=15, min_jitter_s=0.0, max_jitter_s=0.04),
    # light: the clips are already in the tablets' acoustic domain; keep them close to it
    "light": dict(
        augmentation_duration_s=3.2,
        augmentation_probabilities={"SevenBandParametricEQ": 0.1, "TanhDistortion": 0.0,
                                    "PitchShift": 0.1, "BandStopFilter": 0.0, "AddColorNoise": 0.1,
                                    "AddBackgroundNoise": 0.4, "Gain": 1.0, "GainTransition": 0.0,
                                    "RIR": 0.15},
        background_min_snr_db=5, background_max_snr_db=20, min_gain_db=-10, max_gain_db=0,
        min_jitter_s=0.0, max_jitter_s=0.04),
}

_AUG = None


def _init(aug_name):
    global _AUG
    import warnings
    warnings.filterwarnings("ignore")
    from microwakeword.audio.augmentation import Augmentation
    from threadpoolctl import threadpool_limits
    threadpool_limits(1)
    s = int.from_bytes(os.urandom(4), "little")
    random.seed(s)
    np.random.seed(s)
    _AUG = Augmentation(impulse_paths=RIR, background_paths=BG, **AUG[aug_name])


def _read16k(f):
    import soundfile as sf
    from scipy.signal import resample_poly
    x, sr = sf.read(f, dtype="float32", always_2d=True)
    x = x[:, 0]
    if sr != 16000:
        g = gcd(sr, 16000)
        x = resample_poly(x, 16000 // g, sr // g).astype(np.float32)
    return x


def _shard(args):
    files, repeat, slide, out = args
    from microwakeword.audio.audio_utils import generate_features_for_clip
    from mmap_ninja.ragged import RaggedMmap

    def gen():
        for _ in range(repeat):
            for f in files:
                spec = generate_features_for_clip(_AUG.augment_clip(_read16k(f)), 10)
                spec = np.round(spec / SCALE).astype(np.uint16)
                if slide == 1:
                    yield spec
                    continue
                n = spec.shape[0] - slide + 1
                for i in range(slide):
                    yield spec[i:i + n].copy()

    Path(out).parent.mkdir(parents=True, exist_ok=True)
    RaggedMmap.from_generator(out_dir=out, sample_generator=gen(), batch_size=200, verbose=False)
    return len(files) * repeat


def build(set_dir: Path, jobs, aug_name: str, workers: int):
    """jobs: [(split, files, repeat, slide)]"""
    if (set_dir.parent / f"{set_dir.name}.done").exists():
        print("skip", set_dir)
        return
    shutil.rmtree(set_dir, ignore_errors=True)
    tasks = []
    for split, files, repeat, slide in jobs:
        files = sorted(files)
        random.Random(1).shuffle(files)
        n = max(1, min(workers, len(files) // 200))
        for i in range(n):
            tasks.append((files[i::n], repeat, slide, str(set_dir / split / f"shard{i:02d}_mmap")))
        print(f"{set_dir.name}/{split}: {len(files)} clips x{repeat}, slide {slide}, {n} shards", flush=True)
    with get_context("spawn").Pool(workers, initializer=_init, initargs=(aug_name,)) as pool:
        total = sum(pool.imap_unordered(_shard, tasks))
    (set_dir.parent / f"{set_dir.name}.done").touch()
    print("done", set_dir, total, flush=True)


def _split(f: str) -> str:
    h = int(hashlib.md5(f.encode()).hexdigest()[:8], 16) % 100
    return "training" if h < 90 else ("validation" if h < 95 else "testing")


# sound-alike phrases left out of training: one contains the wake word itself, and the closest
# ones would teach the model to reject loosely pronounced "Alexa"s (recall is the goal here)
DROP_NEG = {"Alexa's not here.", "Elexa.", "Eleksa.", "Alessa.", "Alexia.", "Lexa."}


def synth(workers, negall=False):
    idx = dict(line.rstrip("\n").split("\t", 1) for line in open(D / "synth/neg_index.tsv"))
    drop = {i for i, t in idx.items() if t in DROP_NEG}
    assert len(drop) == len(DROP_NEG), (drop, idx)
    # clips the stock model accepts (filter_synth_neg.py)
    excluded = set() if negall else set((D / "synth/neg_excluded.txt").read_text().split())
    for kind in (("neg",) if negall else ("pos", "neg")):
        files = [str(p) for p in (D / "synth" / kind).glob("*/*.wav")
                 if not (kind == "neg" and (p.parent.name.split("_")[1] in drop or str(p) in excluded))]
        by = {"training": [], "validation": [], "testing": []}
        for f in files:
            by[_split(f)].append(f)
        build(FEAT / (f"synth_{kind}" + ("all" if negall else "")),
              [("training", by["training"], 1, 10), ("validation", by["validation"], 1, 10),
               ("testing", by["testing"], 1, 1)], "synth", workers)


def real(aug, workers):
    import csv
    rows = list(csv.DictReader(open(D / "real/real.csv")))
    for k in sorted({r["fold"] for r in rows}):
        for kind, sub, lab, slide in (("pos", "pos", "yes", 10), ("neg", "neg", "no", 10),
                                      ("negfull", "neg_full", "no", 1)):
            files = [str(D / "real" / sub / f"{r['id']}.wav") for r in rows
                     if r["fold"] == k and r["label"] == lab]
            build(FEAT / f"real_{aug}" / f"{kind}_f{k}", [("training", files, COPIES, slide)], aug, workers)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("what", choices=["synth", "synth_negall", "real"])
    ap.add_argument("--aug", default="std", choices=["std", "light"])
    ap.add_argument("--workers", type=int, default=22)
    a = ap.parse_args()
    if a.what == "real":
        real(a.aug, a.workers)
    else:
        synth(a.workers, negall=a.what == "synth_negall")
