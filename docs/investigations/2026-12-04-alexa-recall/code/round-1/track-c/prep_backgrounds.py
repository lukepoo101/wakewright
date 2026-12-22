"""Decode downloaded AudioSet balanced-train parquet shards to 16 kHz mono wav (backgrounds for
augmentation) and unzip the kahrendt negative feature sets. Idempotent.

Expects, under $TC_ROOT/data/dl (TC_ROOT defaults to the working directory), complete downloads:
  audioset/*.parquet          AudioSet balanced-train shards (agkphysics/AudioSet data/bal_train/*.parquet,
                              any names); every shard present is decoded
  kahrendt_<set>.zip          the kahrendt/microwakeword feature sets, <set> one of speech,
                              dinner_party, no_speech, dinner_party_eval (e.g. kahrendt_speech.zip)
Writes data/bg/audioset_16k/<clip>.wav and unzips into data/negative_datasets/ (a
<set>.unzipped marker skips a set already unzipped). Needs the `unzip` command.
Usage: python prep_backgrounds.py"""
import io
import os
import subprocess
from math import gcd
from pathlib import Path

import numpy as np
import pyarrow.parquet as pq
import soundfile as sf
from scipy.signal import resample_poly

D = Path(os.environ.get("TC_ROOT", ".")) / "data"
DL = D / "dl"
OUT = D / "bg/audioset_16k"


def audioset():
    OUT.mkdir(parents=True, exist_ok=True)
    n = 0
    for f in sorted((DL / "audioset").glob("*.parquet")):
        pf = pq.ParquetFile(f)
        for b in pf.iter_batches(batch_size=64, columns=["audio"]):
            for a in b.column("audio").to_pylist():
                name = Path(a["path"]).stem
                o = OUT / f"{name}.wav"
                if o.exists():
                    n += 1
                    continue
                try:
                    x, sr = sf.read(io.BytesIO(a["bytes"]), dtype="float32", always_2d=True)
                except Exception:
                    continue
                x = x.mean(1)
                if sr != 16000:
                    g = gcd(sr, 16000)
                    x = resample_poly(x, 16000 // g, sr // g)
                sf.write(o, np.clip(x, -1, 1), 16000, subtype="PCM_16")
                n += 1
    print("audioset wavs", n)


def negatives():
    out = D / "negative_datasets"
    out.mkdir(exist_ok=True)
    for z in sorted(DL.glob("kahrendt_*.zip")):
        name = z.stem.replace("kahrendt_", "")
        if (out / f"{name}.unzipped").exists():
            continue
        subprocess.run(["unzip", "-q", "-o", str(z), "-d", str(out)], check=True)
        (out / f"{name}.unzipped").touch()
        print("unzipped", name)
    for p in sorted(out.iterdir()):
        print(p)


if __name__ == "__main__":
    negatives()
    audioset()
