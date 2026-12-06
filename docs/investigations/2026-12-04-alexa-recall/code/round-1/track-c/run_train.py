"""Seeded wrapper around the upstream trainer: python run_train.py SEED <model_train_eval args...>
(upstream has no seed option). The seed fixes weight initialisation and the random state of the
process that builds the batches; GPU kernels are nondeterministic, so "seeds" in track C are
independent runs, not exact repeats."""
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
sys.argv = ["model_train_eval"] + sys.argv[2:]
runpy.run_module("microwakeword.model_train_eval", run_name="__main__")
