"""Shared helpers for Inc 3 end-to-end fine-tuning (numpy only; torch imported lazily).

Runs on the GPU machine and on the CPU machine. Fold isolation and the soft clip scores come
from head_exp.common; this module adds the paths, the input quantisation and the source
whitelist for training/mining negatives.

Paths: R2_PC_ROOT (default: the working directory) holds clips/, dev_clips.csv,
stock_spec.npz and work/e2e_ft/; R2_PC_DATA (default: data) holds the microWakeWord feature
sets (negative_datasets/, features/), bg/audioset_16k/ and dl/mit_rirs/.
"""

from __future__ import annotations

import hashlib
import os
from pathlib import Path

import numpy as np

PC_ROOT = Path(os.environ.get("R2_PC_ROOT", "."))
PC_DATA = Path(os.environ.get("R2_PC_DATA", "data"))
E2E_DIR = PC_ROOT / "work" / "e2e_ft"  # data pools, runs
U16_SCALE = np.float32(0.0390625)  # kahrendt / synthetic uint16 feature encoding
SR = 16000
CHUNK = 1280  # clips are streamed in 80 ms chunks
OFFSETS_EVAL = (640, 800, 960)  # leading samples dropped: three phases of the 3-frame inference grid

# Negative windows: 180 frames = 60 inferences from a cold start. The receptive field is
# 49 inferences (conv1 + dw 5/9/13/21 + 5-frame stream), so only the last 12 outputs see
# fully real context; those are the ones the loss scores.
L_WIN = 180
N_OUT = L_WIN // 3
N_VALID = 12
FULL_CONTEXT = 49  # first inference index whose receptive field is all real audio

# Role 1 only. Role 3, Role 4A/4B, holdout, fresh, negatives_used.csv and dinner_party_eval
# are never read for training or mining; synth_negall (keeps sound-alikes stock accepts) is
# never used either.
ROLE1_SOURCES = {
    "speech": "negative_datasets/speech/training/*_mmap",
    "dinner_party": "negative_datasets/dinner_party/training/*_mmap",
    "no_speech": "negative_datasets/no_speech/training/*_mmap",
    "synth_neg": "features/synth_neg/training/*_mmap",
}
SYNTH_POS = "features/synth_pos/training/*_mmap"
DPE = "negative_datasets/dinner_party_eval/*/*_mmap"  # diagnostic only, never trained on
HELD_OUT_MOD = 10  # entry % 10 == 0 is held out of training and mining


def is_train_entry(entry) -> np.ndarray:
    return np.asarray(entry) % HELD_OUT_MOD != 0


def check_source(name: str) -> str:
    if name not in ROLE1_SOURCES:
        raise ValueError(f"{name!r} is not a Role-1 training source (allowed: {sorted(ROLE1_SOURCES)})")
    return ROLE1_SOURCES[name]


def quantize_u16(u16: np.ndarray, input_scale: float, input_zp: int) -> np.ndarray:
    """uint16 features -> int8 model input, with the same float32 ops as
    StockMixedNetQAT.quantize_input (round half to even)."""
    f = np.asarray(u16).astype(np.float32) * U16_SCALE
    q = np.rint(f / np.float32(input_scale) + np.float32(input_zp))
    return np.clip(q, -128, 127).astype(np.int8)


def quantize_float(f: np.ndarray, input_scale: float, input_zp: int) -> np.ndarray:
    q = np.rint(np.asarray(f, np.float32) / np.float32(input_scale) + np.float32(input_zp))
    return np.clip(q, -128, 127).astype(np.int8)


def ids_sha256(ids) -> str:
    return hashlib.sha256("\n".join(sorted(ids)).encode()).hexdigest()
