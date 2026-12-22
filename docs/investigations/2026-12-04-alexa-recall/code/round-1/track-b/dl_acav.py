"""Fetch evenly spread slices of openWakeWord's precomputed ACAV100M negative features.

The full file (davidscripka/openwakeword_features, rev 985bf1b, 17.28 GB, float16
[5,625,000,16,96], CC BY-NC-SA 4.0) downloads at ~1 MB/s per connection, so we take
N_SLICES contiguous slices spread over the file, in parallel, one .npy per slice.
Download only; nothing is uploaded.

Writes $TB_DATA/oww_features/acav/slice_NN.npy (TB_DATA defaults to data, relative to the
working directory).

Usage: python dl_acav.py [n_slices] [rows_per_slice]
"""
import ast
import os
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
import requests

URL = ("https://huggingface.co/datasets/davidscripka/openwakeword_features/resolve/"
       "985bf1b47e7f19c07741af82bfe32d5a9dc56096/openwakeword_features_ACAV100M_2000_hrs_16bit.npy")
OUT = Path(os.environ.get("TB_DATA", "data")) / "oww_features" / "acav"
ROW = 16 * 96 * 2
N_SLICES = int(sys.argv[1]) if len(sys.argv) > 1 else 24
ROWS_PER = int(sys.argv[2]) if len(sys.argv) > 2 else 52_000  # ~160 MB


def header():
    b = requests.get(URL, headers={"Range": "bytes=0-1023"}, timeout=60).content
    hl = int.from_bytes(b[8:10], "little")
    h = ast.literal_eval(b[10:10 + hl].decode())
    return 10 + hl, h


def fetch(args):
    i, off, n = args
    f = OUT / f"slice_{i:02d}.npy"
    if f.exists():
        return i
    part = OUT / f"slice_{i:02d}.part"
    end = off + n * ROW - 1
    while True:
        a = off + (part.stat().st_size if part.exists() else 0)
        if a > end:
            break
        try:
            with requests.get(URL, headers={"Range": f"bytes={a}-{end}"}, stream=True, timeout=120) as r:
                r.raise_for_status()
                with open(part, "ab") as fh:
                    for chunk in r.iter_content(1 << 20):
                        fh.write(chunk)
        except Exception as e:  # noqa: BLE001
            print("retry", i, e, flush=True)
    x = np.frombuffer(part.read_bytes(), np.float16).reshape(n, 16, 96)
    np.save(f, x)
    part.unlink()
    print("done", i, flush=True)
    return i


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    hoff, h = header()
    total = h["shape"][0]
    assert h["descr"] == "<f2" and tuple(h["shape"][1:]) == (16, 96), h
    starts = np.linspace(0, total - ROWS_PER, N_SLICES).astype(int)
    (OUT / "slices.txt").write_text("".join(f"{i} {s} {ROWS_PER}\n" for i, s in enumerate(starts)))
    with ThreadPoolExecutor(N_SLICES) as ex:
        list(ex.map(fetch, [(i, hoff + int(s) * ROW, ROWS_PER) for i, s in enumerate(starts)]))
    print("ALL DONE", flush=True)


if __name__ == "__main__":
    main()
