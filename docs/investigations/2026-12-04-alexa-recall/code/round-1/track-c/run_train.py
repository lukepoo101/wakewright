"""Seeded wrapper around the upstream trainer: python run_train.py SEED <model_train_eval args...>
(upstream has no seed option). The seed fixes weight initialisation and the main process's
random state. It does not fix data order: the batch-building workers below seed themselves from
os.urandom, and GPU kernels are nondeterministic. "Seeds" in track C are independent runs."""
import random
import runpy
import sys

import numpy as np
import tensorflow as tf

# Cap this process's GPU memory (MWW_GPU_MEM_MB) so several trainers share the 12 GB card:
# uncapped, one trainer grabbed ~9.5 GB and parallel runs hit OOM or the driver's slow
# system-memory fallback. Training is CPU-bound (one data-loading thread), so parallel runs pay.
mem = int(__import__("os").environ.get("MWW_GPU_MEM_MB", "0"))
if mem:
    for g in tf.config.list_physical_devices("GPU"):
        tf.config.set_logical_device_configuration(g, [tf.config.LogicalDeviceConfiguration(memory_limit=mem)])

seed = int(sys.argv[1])
random.seed(seed)
np.random.seed(seed)
tf.keras.utils.set_random_seed(seed)
# Parallel batch building (MWW_DATA_WORKERS, default 6). Upstream builds each training batch in
# the main Python thread (random mmap reads + SpecAugment per item), which left the GPU mostly
# idle. Here forked workers build training batches ahead of time with the same get_data code
# (pure numpy, independent random seeds per worker); validation/testing calls are unchanged.
import collections
import multiprocessing as mp
import os

import microwakeword.data as mdata

N_WORK = int(os.environ.get("MWW_DATA_WORKERS", "6"))
_orig_get_data = mdata.FeatureHandler.get_data
_fh = None


def _worker_init():
    s = int.from_bytes(os.urandom(4), "little")
    random.seed(s)
    np.random.seed(s)


def _make_batch(kw):
    return _orig_get_data(_fh, **kw)


class _Prefetch:
    def __init__(self, fh, kw):
        global _fh
        _fh = fh
        self.kw = kw
        self.pool = mp.get_context("fork").Pool(N_WORK, initializer=_worker_init)
        self.q = collections.deque(self.pool.apply_async(_make_batch, (kw,)) for _ in range(N_WORK * 3))

    def next(self):
        r = self.q.popleft()
        self.q.append(self.pool.apply_async(_make_batch, (self.kw,)))
        return r.get()


_pf = {}


def get_data(self, mode, batch_size, features_length, truncation_strategy="default", augmentation_policy=None):
    kw = dict(mode=mode, batch_size=batch_size, features_length=features_length,
              truncation_strategy=truncation_strategy)
    if augmentation_policy is not None:
        kw["augmentation_policy"] = augmentation_policy
    if mode != "training" or N_WORK <= 0:
        return _orig_get_data(self, **kw)
    key = repr(sorted(kw.items(), key=lambda x: x[0]))
    if key not in _pf:  # a new learning-rate phase / policy gets its own producer
        for p in _pf.values():
            p.pool.terminate()
        _pf.clear()
        _pf[key] = _Prefetch(self, kw)
    return _pf[key].next()


mdata.FeatureHandler.get_data = get_data


def _close():
    for p in _pf.values():
        p.pool.terminate()


__import__("atexit").register(_close)

sys.argv = ["model_train_eval"] + sys.argv[2:]
runpy.run_module("microwakeword.model_train_eval", run_name="__main__")
