"""Drop synthetic sound-alike negatives that the stock alexa model accepts.

The stock model fires on many synthetic "Alexis"/"Alex"/"a lexus" clips (TTS or the model,
either way): training them as negatives would make a candidate stricter than stock where
stock fires, against the recall goal. Each clip (16 kHz, 1 s of -55 dBFS noise before and
0.5 s after, level -10 dB) is scored with the stock alexa.tflite (upstream inference, step
10 ms, stride 3); a clip whose peak 2-inference mean is >= 0.5 is excluded.
Writes $TC_ROOT/data/synth/neg_excluded.txt (one path per line) and a per-phrase summary.
TC_ROOT defaults to the working directory; STOCK_TFLITE (default models/stock/alexa.tflite) is
esphome/micro-wake-word-models' models/v2/alexa.tflite."""
import os
from collections import defaultdict
from math import gcd
from multiprocessing import Pool
from pathlib import Path

import numpy as np
import soundfile as sf
from scipy.signal import resample_poly

D = Path(os.environ.get("TC_ROOT", ".")) / "data"
STOCK = os.environ.get("STOCK_TFLITE", "models/stock/alexa.tflite")


def score(f):
    x, sr = sf.read(f, dtype="float32")
    g = gcd(sr, 16000)
    x = resample_poly(x, 16000 // g, sr // g).astype(np.float32)
    rng = np.random.default_rng(0)
    x = np.concatenate([np.zeros(16000, np.float32), x * 0.3, np.zeros(8000, np.float32)])
    x = x + rng.normal(0, 10 ** (-55 / 20), len(x)).astype(np.float32)
    from microwakeword.inference import Model
    m = Model(STOCK, stride=3)  # fresh per clip: upstream Model keeps streaming state between clips
    p = np.asarray(m.predict_clip(np.clip(x, -1, 1), step_ms=10), dtype=np.float32)
    w = np.convolve(p, np.ones(2) / 2, "valid")
    return f, float(w.max()) if len(w) else 0.0


def main():
    if (D / "synth/neg_excluded.txt").exists():
        print("exists: neg_excluded.txt")
        return
    files = sorted(str(p) for p in (D / "synth/neg").glob("*/*.wav"))
    idx = dict(line.rstrip("\n").split("\t", 1) for line in open(D / "synth/neg_index.tsv"))
    with Pool(22) as pool:
        res = pool.map(score, files, chunksize=50)
    bad = [f for f, s in res if s >= 0.5]
    (D / "synth/neg_excluded.txt").write_text("\n".join(bad) + "\n")
    by = defaultdict(lambda: [0, 0])
    for f, s in res:
        k = idx[Path(f).parent.name.split("_")[1]]
        by[k][0] += 1
        by[k][1] += s >= 0.5
    for k, (n, b) in sorted(by.items(), key=lambda kv: -kv[1][1] / kv[1][0]):
        print(f"{k}\t{n}\texcluded {b} ({b / n:.0%})")
    print("total", len(files), "excluded", len(bad))


if __name__ == "__main__":
    main()
