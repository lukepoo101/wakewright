"""The real models: download (or reuse) them and check they behave.

Opt-in: about 2.5 GB to download the first time. Run with
`mise run worker-models-test`; CI runs it from the worker-models workflow
with a cached model directory. Unit tests never come here.

With no recordings in the repository, the meaningful checks are that every
model loads, runs on 3 s of generated audio with no speech in it, answers
`no` and does so within a time budget. The wake word judges are also fed a
clip with no model, which must abstain.
"""

from __future__ import annotations

import os
import time
from pathlib import Path

import pytest

from wakewright_worker.audio import Clip, noise, silence, tone
from wakewright_worker.config import default_cache_dir
from wakewright_worker.judges import JudgeType as Judge
from wakewright_worker.judges.registry import builtin_types
from wakewright_worker.models import ModelCache

pytestmark = pytest.mark.models

# Per 3 s clip, on a 4-vCPU CI runner. Parakeet is the slow one (~1 s there).
BUDGET_MS = {"openwakeword": 2_000, "microwakeword": 1_000, "stt": 10_000}


@pytest.fixture(scope="module")
def judges() -> dict[str, Judge]:
    root = Path(os.environ.get("WAKEWRIGHT_WORKER__CACHE_DIR") or default_cache_dir())
    cache = ModelCache(root)
    out: dict[str, Judge] = {}
    for name, make in builtin_types().items():
        judge = make(cache)
        if judge.external:
            continue
        judge.prepare()
        out[name] = judge
    return out


CLIPS = {
    "silence": silence(),
    "white noise": noise(level=0.1),
    "quiet noise": noise(level=0.005, seed=1),
    "440 Hz tone": tone(),
}


@pytest.mark.parametrize("name", ["openwakeword", "microwakeword", "stt"])
@pytest.mark.parametrize("audio", list(CLIPS))
def test_no_wake_word_in_audio_without_speech(
    judges: dict[str, Judge], name: str, audio: str
) -> None:
    judge = judges[name]
    judge.judge(Clip("alexa", silence(1.0)), {})  # warm up
    t0 = time.perf_counter()
    result = judge.judge(Clip("alexa", CLIPS[audio]), {})
    ms = 1000 * (time.perf_counter() - t0)
    assert result.verdict == "no", result
    assert ms < BUDGET_MS[name], f"{name} took {ms:.0f} ms"
    if name == "stt":
        assert result.transcript is not None
    else:
        assert result.score is not None
        assert result.threshold is not None
        assert result.score < result.threshold


@pytest.mark.parametrize("name", ["openwakeword", "microwakeword"])
def test_every_pinned_wake_word_model_runs(judges: dict[str, Judge], name: str) -> None:
    judge = judges[name]
    assert judge.wake_words is not None
    for word in judge.wake_words:
        assert judge.judge(Clip(word, noise()), {}).verdict == "no"
    assert judge.judge(Clip("computer", noise()), {}).verdict == "abstain"


def test_an_own_model_judges_as_the_bundled_one_does(
    judges: dict[str, Judge], tmp_path: Path
) -> None:
    """Control: the bundled alexa model, run as an owner's own model with its
    manifest's cut-off and window, gives the bundled judge's scores."""
    import json
    import shutil

    from wakewright_worker.judges.microwakeword import WAKE_WORDS
    from wakewright_worker.judges.microwakeword_custom import CustomMicroWakeWordJudge

    root = Path(os.environ.get("WAKEWRIGHT_WORKER__CACHE_DIR") or default_cache_dir())
    pinned = ModelCache(root)
    manifest, model = WAKE_WORDS["alexa"]
    micro = json.loads(pinned.path(manifest).read_text(encoding="utf-8"))["micro"]
    own_cache = ModelCache(tmp_path)
    own_cache.custom_root.mkdir(parents=True)
    shutil.copyfile(pinned.path(model), own_cache.custom_root / "alexa.tflite")
    own = CustomMicroWakeWordJudge(own_cache)
    own.prepare()
    settings = {
        "model_path": "alexa.tflite",
        "wake_word": "alexa",
        "probability_cutoff": micro["probability_cutoff"],
        "sliding_window_size": micro["sliding_window_size"],
    }
    for audio in CLIPS.values():
        clip = Clip("alexa", audio)
        bundled = judges["microwakeword"].judge(clip, {})
        mine = own.judge(clip, settings)
        assert (mine.verdict, mine.score, mine.threshold) == (
            bundled.verdict,
            bundled.score,
            bundled.threshold,
        )
    assert own.judge(Clip("okay_nabu", noise()), settings).verdict == "abstain"


def test_the_prewake_slicer_finds_nothing_in_audio_with_no_speech(judges: dict[str, Judge]) -> None:
    """Silero, pinned, loads beside the stt judge's Parakeet and makes no
    slice of 30 s of noise and silence."""
    import numpy as np

    from wakewright_worker.judges.stt import ParakeetJudge
    from wakewright_worker.prewake import PrewakeSlicer

    stt = judges["stt"]
    assert isinstance(stt, ParakeetJudge)
    slicer = PrewakeSlicer(stt.cache, stt)
    slicer.prepare()
    assert slicer.ready
    audio = np.concatenate([silence(10.0), noise(10.0, level=0.005, seed=2), silence(10.0)])
    t0 = time.perf_counter()
    found = slicer.slice(audio, wake_word="alexa", trigger_ms=31_500, masks=[], fuzzy=True)
    assert found == []
    assert (time.perf_counter() - t0) * 1000 < 10_000
