"""The owner's own microWakeWord model (microwakeword-custom), with a fake
streaming model: the sliding-window mean, the verdict against the cut-off,
wake words it does not cover, and model paths it must refuse."""

from __future__ import annotations

import statistics
from collections.abc import Iterator
from pathlib import Path

import numpy as np
import pytest

from wakewright_worker.audio import Clip, silence
from wakewright_worker.judges import Settings, TemporaryFailure
from wakewright_worker.judges.microwakeword_custom import (
    CustomMicroWakeWordJudge,
    peak_window_mean,
)
from wakewright_worker.models import ModelCache

MODEL = b"\x1c\0\0\0TFL3" + bytes(64)


class FakeModel:
    """Answers one probability per `stride` frames, as pymicro-wakeword does
    with a window of 1, and 0.0 on the frames in between."""

    def __init__(self, probabilities: list[float], stride: int = 3) -> None:
        self.probabilities = probabilities
        self.stride = stride
        self.resets = 0
        self._frame = 0
        self._step = 0

    def reset(self) -> None:
        self.resets += 1
        self._frame = 0
        self._step = 0

    def process_streaming_prob(self, features: np.ndarray) -> float | None:
        self._frame += 1
        if self._frame % self.stride:
            return 0.0
        p = self.probabilities[self._step] if self._step < len(self.probabilities) else 0.0
        self._step += 1
        return p


def frames(count: int):
    def make(_pcm: bytes) -> Iterator[np.ndarray]:
        for _ in range(count):
            yield np.zeros((1, 1, 40), dtype=np.float32)

    return make


def judge_with(
    tmp_path: Path, model: FakeModel, n_frames: int | None = None
) -> tuple[CustomMicroWakeWordJudge, list[Path]]:
    cache = ModelCache(tmp_path)
    cache.custom_root.mkdir(parents=True)
    (cache.custom_root / "mine.tflite").write_bytes(MODEL)
    loaded: list[Path] = []

    def loader(path: Path) -> FakeModel:
        loaded.append(path)
        return model

    count = n_frames if n_frames is not None else model.stride * len(model.probabilities)
    judge = CustomMicroWakeWordJudge(cache, loader=loader, frames=frames(count))
    judge.prepare()
    return judge, loaded


def settings(**extra: object) -> Settings:
    base: dict[str, object] = {
        "model_path": "mine.tflite",
        "wake_word": "Alexa",
        "probability_cutoff": 0.65,
        "sliding_window_size": 3,
    }
    return base | extra  # type: ignore[return-value]


def test_peak_window_mean() -> None:
    assert peak_window_mean([0.1, 0.9, 0.8, 0.7, 0.0], 3) == pytest.approx(0.8)
    assert peak_window_mean([0.2, 0.4], 1) == 0.4
    # Fewer probabilities than the window: a device would not have fired.
    assert peak_window_mean([0.99, 0.99], 3) == 0.0
    assert peak_window_mean([], 1) == 0.0
    with pytest.raises(ValueError, match="at least one"):
        peak_window_mean([0.5], 0)


def test_the_score_is_the_peak_sliding_window_mean(tmp_path: Path) -> None:
    probabilities = [0.0, 0.2, 0.9, 0.95, 0.4, 0.1, 0.8, 0.0]
    judge, _ = judge_with(tmp_path, FakeModel(probabilities))
    result = judge.judge(Clip("alexa", silence()), settings())
    # Computed independently: every window of three consecutive probabilities.
    expected = max(statistics.mean(probabilities[i : i + 3]) for i in range(6))
    assert expected == pytest.approx(0.75)
    assert result.score == round(expected, 4)
    assert result.threshold == 0.65
    assert result.verdict == "yes"
    assert result.detail is not None
    assert "mine.tflite" in result.detail
    # One spike is not enough over a wider window.
    judge, _ = judge_with(tmp_path / "w", FakeModel(probabilities))
    wide = judge.judge(Clip("alexa", silence()), settings(sliding_window_size=5))
    assert wide.score == round(statistics.mean(probabilities[2:7]), 4)
    assert wide.verdict == "no"


def test_the_verdict_is_against_the_cut_off(tmp_path: Path) -> None:
    probabilities = [0.7, 0.7, 0.7]
    judge, _ = judge_with(tmp_path, FakeModel(probabilities))
    clip = Clip("alexa", silence())
    assert judge.judge(clip, settings(probability_cutoff=0.69)).verdict == "yes"
    # At the cut-off is not above it, as on a device.
    assert judge.judge(clip, settings(probability_cutoff=0.7)).verdict == "no"
    assert judge.judge(clip, settings(probability_cutoff=0.9)).verdict == "no"


def test_only_inference_steps_count_toward_the_window(tmp_path: Path) -> None:
    # Stride 3: the zeros the library gives between inferences must not
    # dilute the mean.
    judge, _ = judge_with(tmp_path, FakeModel([0.9, 0.9], stride=3))
    result = judge.judge(Clip("alexa", silence()), settings(sliding_window_size=2))
    assert result.score == 0.9


def test_defaults_when_the_numbers_are_unset(tmp_path: Path) -> None:
    judge, _ = judge_with(tmp_path, FakeModel([0.66] * 5))
    result = judge.judge(
        Clip("alexa", silence()), {"model_path": "mine.tflite", "wake_word": "alexa"}
    )
    assert result.threshold == 0.65
    assert result.verdict == "yes"
    judge, _ = judge_with(tmp_path / "w", FakeModel([0.66] * 4))
    # Four probabilities never fill the default window of five.
    short = judge.judge(
        Clip("alexa", silence()), {"model_path": "mine.tflite", "wake_word": "alexa"}
    )
    assert short.score == 0.0
    assert short.verdict == "no"


def test_other_wake_words_abstain(tmp_path: Path) -> None:
    judge, loaded = judge_with(tmp_path, FakeModel([0.99] * 5))
    result = judge.judge(Clip("hey_jarvis", silence()), settings())
    assert result.verdict == "abstain"
    assert result.detail is not None
    assert "'hey_jarvis'" in result.detail
    assert "alexa" in result.detail
    assert loaded == []
    assert judge.judge(Clip("ALEXA", silence()), settings(wake_word="alexa")).verdict == "yes"


def test_the_model_loads_once_and_resets_for_each_clip(tmp_path: Path) -> None:
    model = FakeModel([0.1] * 5)
    judge, loaded = judge_with(tmp_path, model)
    for _ in range(3):
        judge.judge(Clip("alexa", silence()), settings())
    assert len(loaded) == 1
    assert model.resets == 3


@pytest.mark.parametrize(
    ("path", "message"),
    [
        ("", "set the model path"),
        ("../models/elsewhere.tflite", "inside"),
        ("sub/../../x.tflite", "inside"),
        ("..\\x.tflite", "inside"),
        ("/etc/x.tflite", "relative"),
        ("C:\\models\\x.tflite", "relative"),
        ("mine.onnx", ".tflite"),
        ("missing.tflite", "no model file"),
        ("mine\0.tflite", "NUL"),
    ],
)
def test_bad_model_paths_pause_the_judge(tmp_path: Path, path: str, message: str) -> None:
    judge, loaded = judge_with(tmp_path, FakeModel([0.9] * 5))
    with pytest.raises(TemporaryFailure, match=message):
        judge.judge(Clip("alexa", silence()), settings(model_path=path))
    assert loaded == []


def test_a_link_out_of_the_directory_is_refused(tmp_path: Path) -> None:
    judge, loaded = judge_with(tmp_path, FakeModel([0.9] * 5))
    outside = tmp_path / "outside.tflite"
    outside.write_bytes(MODEL)
    (tmp_path / "custom-models" / "link.tflite").symlink_to(outside)
    with pytest.raises(TemporaryFailure, match="inside"):
        judge.judge(Clip("alexa", silence()), settings(model_path="link.tflite"))
    assert loaded == []


def test_a_file_that_is_not_a_model_is_refused(tmp_path: Path) -> None:
    judge, loaded = judge_with(tmp_path, FakeModel([0.9] * 5))
    (tmp_path / "custom-models" / "junk.tflite").write_bytes(b"not a model at all")
    with pytest.raises(TemporaryFailure, match="not a TensorFlow Lite model"):
        judge.judge(Clip("alexa", silence()), settings(model_path="junk.tflite"))
    assert loaded == []


def test_a_model_that_fails_to_load_pauses_the_judge(tmp_path: Path) -> None:
    cache = ModelCache(tmp_path)
    cache.custom_root.mkdir(parents=True)
    (cache.custom_root / "mine.tflite").write_bytes(MODEL)

    def broken(_path: Path) -> FakeModel:
        raise ValueError("Unsupported quantized tensor type")

    judge = CustomMicroWakeWordJudge(cache, loader=broken, frames=frames(3))
    judge.prepare()
    with pytest.raises(TemporaryFailure, match=r"cannot load the model mine\.tflite"):
        judge.judge(Clip("alexa", silence()), settings())


@pytest.mark.parametrize(
    ("extra", "message"),
    [
        ({"wake_word": ""}, "wake word"),
        ({"probability_cutoff": 0}, "cut-off"),
        ({"probability_cutoff": 1}, "cut-off"),
        ({"sliding_window_size": 0}, "sliding window"),
        ({"sliding_window_size": 2.5}, "sliding window"),
        ({"sliding_window_size": 101}, "sliding window"),
    ],
)
def test_bad_settings_pause_the_judge(
    tmp_path: Path, extra: dict[str, object], message: str
) -> None:
    judge, _ = judge_with(tmp_path, FakeModel([0.9] * 5))
    with pytest.raises(TemporaryFailure, match=message):
        judge.judge(Clip("alexa", silence()), settings(**extra))


def test_it_offers_its_settings_form() -> None:
    judge = CustomMicroWakeWordJudge(ModelCache(Path("unused")))
    fields = {s.key: s.to_wire() for s in judge.settings}
    assert list(fields) == ["model_path", "wake_word", "probability_cutoff", "sliding_window_size"]
    assert fields["model_path"]["required"] is True
    assert fields["wake_word"]["required"] is True
    assert fields["probability_cutoff"]["default"] == 0.65
    assert fields["sliding_window_size"]["default"] == 5
    assert all(f["affectsVerdict"] for f in fields.values())
    assert judge.wake_words is None
    assert judge.external is False
