"""Exact int8 tensor 66 ([N, 320], the flattened 5-frame stream fed to the dense layer)
from a streaming mWW .tflite (stock or patched), at full XNNPACK speed.

The model is re-serialised with subgraph 0 outputs [69, 66]: the graph, weights and op
versions are unchanged and LiteRT still delegates everything except QUANTIZE to one
XNNPACK partition; tensor 66 just becomes a partition output. Output 69 stays the
model's uint8 probability, so each run also yields the deployed scores.

Applying the stock int8 dense + logistic to tensor 66 (int8_ref.dense_from_feat66 or
StockMixedNetQAT.forward_head) reproduces output 69 bit-for-bit (tests/test_stock_parity.py:
test_tensor66_extractor_bit_exact, test_qat_perturbed_matches_patched_litert).

CLI (dev clips only; holdout clips are never read):
  PYTHONPATH=round-2 python -m stock_qat.extract_features --tag stock
reads $R2_DATA/dataset.parquet (columns id, holdout) and $R2_DATA/clips/<id>.wav (16 kHz
mono int16), and writes $R2_WORK/feat66/<tag>.pkl:
  {"tag", "model", "sha256", "offsets", "q66": {clip_id: [int8 [N, 320] per offset]},
   "u8": {clip_id: [uint8 [N] per offset]}, "t_ms": {clip_id: [int32 [N] per offset]}}
Each offset drops that many leading samples before streaming; probabilities are u8 / 255.
R2_DATA defaults to data and R2_WORK to work, both relative to the working directory.
"""

from __future__ import annotations

import argparse
import hashlib
import os
import pickle
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import numpy as np

from .flatbuf import (
    FEAT_TENSOR,
    OUTPUT_TENSOR,
    STOCK_TFLITE,
    delegation_signature,
    extract_stock_spec,
    with_outputs,
)
from .int8_ref import quantize_features

WORK = Path(os.environ.get("R2_WORK", "work"))
DATA = Path(os.environ.get("R2_DATA", "data"))
CHUNK = 1280  # samples streamed per step (80 ms)
OFFSETS_EVAL = [640, 800, 960]  # leading samples dropped: three phases of the 3-frame inference grid


def features(pcm: np.ndarray, frontend=None) -> np.ndarray:
    """int16 PCM -> (n, 40) float pymicro-features frontend output, 10 ms step, fed in
    160-sample steps. Pass the same `frontend` across calls to keep its state."""
    from pymicro_features import MicroFrontend

    fe = frontend or MicroFrontend()
    b = np.asarray(pcm, np.int16).tobytes()
    out = []
    i = 0
    while i + 320 <= len(b):
        o = fe.process_samples(b[i : i + 320])
        i += o.samples_read * 2
        if o.features:
            out.append(o.features)
        if o.samples_read == 0:
            break
    return np.asarray(out, dtype=np.float32).reshape(-1, 40)


class Tensor66Extractor:
    def __init__(self, tflite: str | Path = STOCK_TFLITE, check: bool = True):
        from ai_edge_litert.interpreter import Interpreter

        self.path = Path(tflite)
        base = self.path.read_bytes()
        self.sha256 = hashlib.sha256(base).hexdigest()
        self.spec = extract_stock_spec(self.path)
        self.raw = with_outputs(base, [OUTPUT_TENSOR, FEAT_TENSOR])
        if check:
            sig = delegation_signature(self.raw)
            if sig["n_partitions"] != 1 or sig["non_delegated"] != ["QUANTIZE"]:
                raise RuntimeError(f"tap model delegation differs: {sig}")
        self._Interpreter = Interpreter
        self.reset()

    def reset(self) -> None:
        """Fresh interpreter = CALL_ONCE re-initialises the stream states."""
        self.it = self._Interpreter(model_content=self.raw, num_threads=1)
        self.it.allocate_tensors()
        self._in = self.it.get_input_details()[0]["index"]

    def run_quantized(self, q: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        """Continue streaming int8 input (T, 40) -> (int8 [N, 320], uint8 [N]); no reset."""
        n = len(q) // 3
        q = np.asarray(q[: 3 * n], np.int8).reshape(n, 1, 3, 40)
        feats = np.empty((n, 320), np.int8)
        out = np.empty(n, np.uint8)
        for k in range(n):
            self.it.set_tensor(self._in, q[k])
            self.it.invoke()
            feats[k] = self.it.get_tensor(FEAT_TENSOR).reshape(320)
            out[k] = self.it.get_tensor(OUTPUT_TENSOR).reshape(-1)[0]
        return feats, out

    def run_features(self, feats: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        """Float frontend features (T, 40) from a cold start."""
        self.reset()
        return self.run_quantized(quantize_features(self.spec, feats))

    def run_clip(self, pcm: np.ndarray, prime: np.ndarray | None = None):
        """Stream int16 PCM in 80 ms chunks through one frontend from a cold model; `prime`
        is optional audio streamed first. Returns (int8 [N, 320], uint8 [N], t_ms int32 [N]),
        t_ms being the end of the chunk in which each inference ran."""
        from pymicro_features import MicroFrontend

        self.reset()
        fe = MicroFrontend()
        if prime is not None and len(prime):
            self.run_quantized(quantize_features(self.spec, features(prime, fe)))
        acc, qs, ts = [], [], []
        for c in range(-(-len(pcm) // CHUNK)):
            chunk = pcm[c * CHUNK : (c + 1) * CHUNK]
            now = (c * CHUNK + len(chunk)) // 16
            for f in features(chunk, fe):
                acc.append(f)
                if len(acc) == 3:
                    qs.append(quantize_features(self.spec, np.asarray(acc)))
                    ts.append(now)
                    acc = []
        if not qs:
            return np.empty((0, 320), np.int8), np.empty(0, np.uint8), np.empty(0, np.int32)
        f66, u8 = self.run_quantized(np.concatenate(qs))
        return f66, u8, np.asarray(ts, np.int32)


_ex: Tensor66Extractor | None = None


def _init(path: str) -> None:
    global _ex
    _ex = Tensor66Extractor(path, check=False)


def _one(job):
    import soundfile as sf

    cid, offsets = job
    pcm, sr = sf.read(DATA / "clips" / f"{cid}.wav", dtype="int16")
    assert sr == 16000
    res = [_ex.run_clip(pcm[off:]) for off in offsets]
    return cid, [r[0] for r in res], [r[1] for r in res], [r[2] for r in res]


def dev_clip_ids() -> list[str]:
    import pandas as pd

    d = pd.read_parquet(DATA / "dataset.parquet", columns=["id", "holdout"])
    return d[~d.holdout].id.tolist()


def build(tflite: str | Path, tag: str, offsets: list[int], ids: list[str] | None = None,
          workers: int = 16, out: Path | None = None) -> dict:
    dev = set(dev_clip_ids())
    ids = sorted(dev) if ids is None else ids
    if not set(ids) <= dev:
        raise ValueError("only dev (holdout == False) clips may be extracted here")
    Tensor66Extractor(tflite)  # delegation check once
    q66, u8, tms = {}, {}, {}
    with ProcessPoolExecutor(workers, initializer=_init, initargs=(str(tflite),)) as ex:
        for cid, f, o, t in ex.map(_one, [(c, offsets) for c in ids], chunksize=4):
            q66[cid], u8[cid], tms[cid] = f, o, t
    res = {"tag": tag, "model": str(tflite), "sha256": hashlib.sha256(Path(tflite).read_bytes()).hexdigest(),
           "offsets": offsets, "q66": q66, "u8": u8, "t_ms": tms}
    out = out or WORK / "feat66" / f"{tag}.pkl"
    out.parent.mkdir(parents=True, exist_ok=True)
    with open(out, "wb") as fh:
        pickle.dump(res, fh)
    return res


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--tflite", default=str(STOCK_TFLITE))
    ap.add_argument("--tag", required=True)
    ap.add_argument("--offsets", type=int, nargs="+", default=OFFSETS_EVAL)
    ap.add_argument("--limit", type=int)
    ap.add_argument("--workers", type=int, default=16)
    a = ap.parse_args()
    ids = sorted(dev_clip_ids())[: a.limit] if a.limit else None
    res = build(a.tflite, a.tag, a.offsets, ids, a.workers)
    n = sum(len(x) for v in res["q66"].values() for x in v)
    print(f"{len(res['q66'])} clips x {len(a.offsets)} offsets, {n} inferences -> {WORK / 'feat66' / (a.tag + '.pkl')}")


if __name__ == "__main__":
    main()
