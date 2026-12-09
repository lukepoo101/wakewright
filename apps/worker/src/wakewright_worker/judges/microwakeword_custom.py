"""A microWakeWord model the owner supplies, run as an extra judge.

The bundled `microwakeword` type runs pinned, downloaded models. This type
runs one `.tflite` file the owner puts in the worker's custom model
directory (`<cache dir>/custom-models`, so `/cache/custom-models` in the
image) with a cut-off and sliding window from the judge's settings, so a
model being trained can be compared with the others on real clips. Give
the judge weight 0 to run it in the shadow: its verdicts and scores are on
every clip page but it never changes an outcome.

The clip runs through the same micro frontend as the bundled type and is
followed by 0.5 s of silence. The model is fed `stride` feature frames at a
time and gives one probability per step; the score is the highest mean of
`sliding_window_size` consecutive probabilities (0 if the clip gives fewer),
and the verdict is yes when that mean is above `probability_cutoff`.

The model path is relative to the custom model directory and must stay in
it. A missing, unreadable or escaping path pauses the judge with a message
on the Judges page (a `TemporaryFailure`) instead of recording abstentions,
so every clip is judged once the file is in place. Replacing the file at
the same path does not judge clips again: give a new model a new file name.
"""

from __future__ import annotations

import hashlib
import statistics
from collections.abc import Callable, Iterator, Sequence
from dataclasses import dataclass
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import Protocol

import numpy as np

from wakewright_worker.audio import SAMPLE_RATE, Clip
from wakewright_worker.judges import (
    JudgeResult,
    JudgeType,
    Kind,
    Setting,
    Settings,
    TemporaryFailure,
    no_model,
    normalise_wake_word,
    number_setting,
    text_setting,
)
from wakewright_worker.models import ModelCache

# Bump when the inference below changes in a way that can change a verdict.
LOGIC = 1
TRAILING_SILENCE = SAMPLE_RATE // 2
DEFAULT_CUTOFF = 0.65
DEFAULT_WINDOW = 5
MAX_WINDOW = 100
TFLITE_IDENTIFIER = b"TFL3"


class FrameModel(Protocol):
    """What the judge needs of a streaming model: pymicro-wakeword's
    `MicroWakeWord` loaded with a window of 1, or a fake in tests."""

    @property
    def stride(self) -> int: ...

    def reset(self) -> None: ...

    def process_streaming_prob(self, features: np.ndarray) -> float | None: ...


Loader = Callable[[Path], FrameModel]
Frames = Callable[[bytes], Iterator[np.ndarray]]


def peak_window_mean(probabilities: Sequence[float], size: int) -> float:
    """The highest mean of `size` consecutive probabilities; 0.0 when there
    are fewer than `size`, as a device never fires before its window fills."""
    if size < 1:
        raise ValueError("the window holds at least one probability")
    if len(probabilities) < size:
        return 0.0
    return max(
        statistics.mean(probabilities[i : i + size]) for i in range(len(probabilities) - size + 1)
    )


def model_path(root: Path, raw: str) -> Path:
    """The model file `raw` names, relative to `root`, checked to be a
    `.tflite` file inside it."""
    if not raw:
        raise TemporaryFailure("set the model path: a .tflite file in the custom model directory")
    if "\0" in raw:
        raise TemporaryFailure("the model path must not contain a NUL character")
    if (
        PurePosixPath(raw).is_absolute()
        or PureWindowsPath(raw).is_absolute()
        or PureWindowsPath(raw).drive
    ):
        raise TemporaryFailure(
            "the model path must be relative to the custom model directory, not absolute"
        )
    parts = PurePosixPath(raw.replace("\\", "/")).parts
    if ".." in parts:
        raise TemporaryFailure("the model path must stay inside the custom model directory")
    if not raw.lower().endswith(".tflite"):
        raise TemporaryFailure("the model path must name a .tflite file")
    base = root.resolve()
    path = base.joinpath(*parts).resolve()
    # A symbolic link may not lead out of the directory either.
    if not path.is_relative_to(base):
        raise TemporaryFailure("the model path must stay inside the custom model directory")
    if not path.is_file():
        raise TemporaryFailure(f"no model file {raw!r} in the worker's custom model directory")
    return path


@dataclass(frozen=True)
class _Options:
    path: Path
    wake_word: str
    cutoff: float
    window: int


def _options(root: Path, settings: Settings) -> _Options:
    wake_word = normalise_wake_word(text_setting(settings, "wake_word"))
    if not wake_word:
        raise TemporaryFailure("set the wake word the model listens for")
    cutoff = number_setting(settings, "probability_cutoff", DEFAULT_CUTOFF)
    if not 0 < cutoff < 1:
        raise TemporaryFailure("the probability cut-off must be between 0 and 1")
    window = number_setting(settings, "sliding_window_size", DEFAULT_WINDOW)
    if window != int(window) or not 1 <= window <= MAX_WINDOW:
        raise TemporaryFailure(f"the sliding window must be a whole number from 1 to {MAX_WINDOW}")
    path = model_path(root, text_setting(settings, "model_path"))
    return _Options(path, wake_word, cutoff, int(window))


def _features(pcm: bytes) -> Iterator[np.ndarray]:
    from pymicro_wakeword import MicroWakeWordFeatures  # noqa: PLC0415

    features = MicroWakeWordFeatures()
    for audio in (pcm, bytes(2 * TRAILING_SILENCE)):
        yield from features.process_streaming(audio)


def _tflite_library() -> Path:
    import pymicro_wakeword  # noqa: PLC0415

    lib_dir = Path(pymicro_wakeword.__file__).parent / "lib"
    for lib in lib_dir.glob("*tensorflowlite_c.*"):
        return lib
    raise RuntimeError(f"pymicro-wakeword has no TensorFlow Lite library in {lib_dir}")


def _load(path: Path) -> FrameModel:
    from pymicro_wakeword import MicroWakeWord  # noqa: PLC0415

    # A window of 1 makes the library return each step's own probability:
    # the judge averages them itself, with the judge's window.
    return MicroWakeWord(
        path.stem,
        wake_word=path.stem,
        tflite_model=path,
        probability_cutoff=DEFAULT_CUTOFF,
        sliding_window_size=1,
        trained_languages=[],
        libtensorflowlite_c_path=_tflite_library(),
    )


class CustomMicroWakeWordJudge(JudgeType):
    id = "microwakeword-custom"
    name = "microWakeWord (own model)"
    kind: Kind = "wake_word_model"
    description = (
        "A microWakeWord .tflite model you supply, from the worker's custom model directory, "
        "with your own cut-off and sliding window. Give it weight 0 to compare it with the "
        "other judges without changing any outcome."
    )
    version = f"custom+{LOGIC}"
    settings = (
        Setting(
            "model_path",
            "Model file",
            required=True,
            help="A .tflite file, relative to the worker's custom model directory "
            "(/cache/custom-models in the image).",
            placeholder="my_wake_word.tflite",
        ),
        Setting(
            "wake_word",
            "Wake word",
            required=True,
            help="The wake word the model listens for. Clips of other wake words are not judged.",
            placeholder="alexa",
        ),
        Setting(
            "probability_cutoff",
            "Probability cut-off",
            type="number",
            default=DEFAULT_CUTOFF,
            minimum=0.01,
            maximum=0.99,
            help="Yes when the sliding-window mean is above this.",
        ),
        Setting(
            "sliding_window_size",
            "Sliding window",
            type="number",
            default=DEFAULT_WINDOW,
            minimum=1,
            maximum=MAX_WINDOW,
            help="How many consecutive model probabilities are averaged.",
        ),
    )

    def __init__(
        self, cache: ModelCache, *, loader: Loader = _load, frames: Frames = _features
    ) -> None:
        self._root = cache.custom_root
        self._loader = loader
        self._frames = frames
        self._prepared = False
        # (path, size, mtime) -> model and its SHA-256, so a model loads once.
        self._models: dict[tuple[Path, int, int], tuple[FrameModel, str]] = {}

    def prepare(self) -> None:
        # Models are loaded on first use: which ones depends on the judges' settings.
        self._prepared = True

    def judge(self, clip: Clip, settings: Settings) -> JudgeResult:
        if not self._prepared:
            raise RuntimeError("microwakeword-custom judge used before prepare()")
        opts = _options(self._root, settings)
        if normalise_wake_word(clip.wake_word) != opts.wake_word:
            return no_model(self.name, clip.wake_word, frozenset({opts.wake_word}))
        model, digest = self._model(opts.path)
        model.reset()
        stride = max(1, model.stride)
        probabilities: list[float] = []
        for n, frame in enumerate(self._frames(clip.pcm), start=1):
            probability = model.process_streaming_prob(frame)
            # The model runs once every `stride` frames; in between, the
            # library answers 0.0 without running it.
            if probability is not None and n % stride == 0:
                probabilities.append(probability)
        peak = peak_window_mean(probabilities, opts.window)
        return JudgeResult(
            verdict="yes" if peak > opts.cutoff else "no",
            score=round(peak, 4),
            threshold=opts.cutoff,
            detail=f"model {opts.path.name} (sha256 {digest[:12]}), window {opts.window}",
        )

    def _model(self, path: Path) -> tuple[FrameModel, str]:
        try:
            stat = path.stat()
            key = (path, stat.st_size, stat.st_mtime_ns)
            if key in self._models:
                return self._models[key]
            data = path.read_bytes()
        except OSError as e:
            raise TemporaryFailure(
                f"cannot read the model file {path.name}: {e.strerror}"
            ) from None
        # A TensorFlow Lite flatbuffer names itself at bytes 4 to 8. Checked
        # first: the native library does not fail cleanly on other files.
        if data[4:8] != TFLITE_IDENTIFIER:
            raise TemporaryFailure(f"{path.name} is not a TensorFlow Lite model")
        try:
            model = self._loader(path)
        except Exception as e:  # noqa: BLE001 - shown on the judge, not a crash
            raise TemporaryFailure(f"cannot load the model {path.name}: {e}") from None
        # Only the newest load of each path is kept.
        for stale in [k for k in self._models if k[0] == path]:
            del self._models[stale]
        self._models[key] = (model, hashlib.sha256(data).hexdigest())
        return self._models[key]
