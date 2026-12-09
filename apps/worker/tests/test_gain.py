"""Opt-in speech level normalisation for speech to text (judges/gain.py):
off by default, measured on speech frames rather than the whole clip,
never raising silence or steady noise, capped, peak-limited, applied to
the transcribed copy only, and stamped on the result."""

from __future__ import annotations

import math
from typing import Any

import numpy as np
import numpy.typing as npt
import pytest
from fakes import FakeService

from wakewright_worker.audio import SAMPLE_RATE, Clip, noise, silence, write_wav
from wakewright_worker.client import Result
from wakewright_worker.judges import JudgeResult, Settings
from wakewright_worker.judges.elevenlabs import ElevenLabsJudge
from wakewright_worker.judges.gain import (
    PEAK_CEILING,
    Gain,
    for_transcription,
    gain_db,
    speech_level_dbfs,
)
from wakewright_worker.judges.openai_compatible import OpenAICompatibleJudge
from wakewright_worker.judges.speech import SpeechToTextJudge

KEY = "sk-test-not-a-real-key-0123456789"
ON: dict[str, Any] = {"normalize_gain": True}


def words_at(rms_dbfs: float, *, floor_dbfs: float = -70.0) -> npt.NDArray[np.int16]:
    """Three seconds of three 400 ms tone bursts, a stand-in for words, at the
    given RMS level over a faint noise floor."""
    t = np.arange(3 * SAMPLE_RATE) / SAMPLE_RATE
    amplitude = math.sqrt(2) * 10 ** (rms_dbfs / 20)
    x = np.sin(2 * np.pi * 300 * t) * amplitude
    on = np.zeros_like(t, dtype=bool)
    for start in (0.3, 1.2, 2.1):
        on[int(start * SAMPLE_RATE) : int((start + 0.4) * SAMPLE_RATE)] = True
    floor = np.random.default_rng(1).normal(0.0, 10 ** (floor_dbfs / 20), len(t))
    return ((np.where(on, x, 0.0) + floor).clip(-1, 1) * 32767).astype(np.int16)


def level(samples: npt.NDArray[np.int16]) -> float:
    return speech_level_dbfs(Clip("alexa", samples))[0]


def peak_dbfs(samples: npt.NDArray[np.int16]) -> float:
    return 20 * math.log10(int(np.max(np.abs(samples.astype(np.int32)))) / 32768)


class Recording(SpeechToTextJudge):
    """A speech-to-text type that keeps what it was asked to transcribe."""

    id = "recording"
    name = "Recording"
    version = "recording+1"

    def __init__(self) -> None:
        self.heard: list[Clip] = []

    def transcribe(self, clip: Clip, settings: Settings) -> str:
        self.heard.append(clip)
        return "alexa"


def test_off_by_default_the_clip_is_transcribed_as_recorded() -> None:
    clip = Clip("alexa", words_at(-38))
    for settings in ({}, {"normalize_gain": False}, {"target_dbfs": -10, "max_gain_db": 30}):
        sent, gain = for_transcription(clip, settings)
        assert sent is clip
        assert gain == Gain(normalized=False)
        judge = Recording()
        result = judge.judge(clip, settings)
        assert write_wav(judge.heard[0].samples) == write_wav(clip.samples)
        assert result == JudgeResult("yes", transcript="alexa")


def test_off_by_default_a_cloud_type_uploads_the_same_bytes(service: FakeService) -> None:
    clip = Clip("hey_jarvis", words_at(-38))
    settings = {"base_url": f"{service.url}/v1", "api_key": KEY, "model": "whisper-1"}
    result = OpenAICompatibleJudge().judge(clip, settings)
    assert write_wav(clip.samples) in service.requests[0]["body"]
    assert (result.gain_normalized, result.gain_applied_db, result.detail) == (False, 0.0, None)


def test_the_level_is_measured_on_speech_frames_not_the_whole_clip() -> None:
    samples = words_at(-30)
    assert level(samples) == pytest.approx(-30, abs=0.1)
    # Whole-clip RMS is lower: most of the clip is the gaps between words.
    whole = 10 * math.log10(float(np.mean((samples / 32768.0) ** 2)))
    assert whole < -33


def test_quiet_speech_is_raised_to_the_target() -> None:
    clip = Clip("alexa", words_at(-30))
    sent, gain = for_transcription(clip, ON)
    assert gain.normalized
    assert gain.applied_db == pytest.approx(10, abs=0.1)
    assert level(sent.samples) == pytest.approx(-20, abs=0.1)


def test_very_quiet_speech_is_raised_by_at_most_the_cap() -> None:
    clip = Clip("alexa", words_at(-38))
    sent, gain = for_transcription(clip, ON)
    assert gain.applied_db == pytest.approx(18, abs=0.1)
    assert level(sent.samples) == pytest.approx(-20, abs=0.15)

    clip = Clip("alexa", words_at(-45))
    sent, gain = for_transcription(clip, ON)
    assert gain.applied_db == 18.0
    assert level(sent.samples) == pytest.approx(-27, abs=0.1)

    sent, gain = for_transcription(clip, ON | {"max_gain_db": 6})
    assert gain.applied_db == 6.0

    sent, gain = for_transcription(Clip("alexa", words_at(-30)), ON | {"target_dbfs": -26})
    assert level(sent.samples) == pytest.approx(-26, abs=0.1)


@pytest.mark.parametrize(
    "samples",
    [
        pytest.param(silence(), id="digital silence"),
        pytest.param(silence(0), id="no samples at all"),
        pytest.param(noise(level=10 ** (-65 / 20)), id="noise at -65 dBFS"),
        pytest.param(words_at(-60, floor_dbfs=-90), id="words below the speech floor"),
        # Steady noise loud enough to measure is still not speech: no contrast.
        pytest.param(noise(level=10 ** (-40 / 20)), id="steady noise at -40 dBFS"),
    ],
)
def test_silence_and_steady_noise_are_never_raised(samples: npt.NDArray[np.int16]) -> None:
    clip = Clip("alexa", samples)
    sent, gain = for_transcription(clip, ON)
    assert sent is clip
    assert gain == Gain(normalized=True, applied_db=0.0)


def test_an_empty_clip_measures_as_silence() -> None:
    assert speech_level_dbfs(Clip("alexa", silence(0))) == (-math.inf, -math.inf)
    assert gain_db(Clip("alexa", silence(0)), -20, 18) == 0.0


@pytest.mark.parametrize("bad", [math.nan, math.inf, -math.inf])
def test_a_setting_that_is_not_a_finite_number_gives_no_gain(bad: float) -> None:
    clip = Clip("alexa", words_at(-30))
    assert gain_db(clip, bad, 18) == 0.0
    assert gain_db(clip, -20, bad) == 0.0


def test_loud_speech_is_left_as_it_is() -> None:
    clip = Clip("alexa", words_at(-10))
    sent, gain = for_transcription(clip, ON)
    assert sent is clip
    assert gain.applied_db == 0.0


def test_the_peak_is_kept_below_minus_one_dbfs() -> None:
    samples = words_at(-30)
    samples[SAMPLE_RATE] = round(32767 * 10 ** (-3 / 20))  # one transient at -3 dBFS
    clip = Clip("alexa", samples)
    assert gain_db(clip, -20, 18) == pytest.approx(2, abs=0.01)
    sent, gain = for_transcription(clip, ON)
    assert 0 < gain.applied_db <= 2
    assert peak_dbfs(sent.samples) <= -1.0
    # Nothing at full scale, at any setting.
    sent, _ = for_transcription(clip, ON | {"target_dbfs": -6, "max_gain_db": 30})
    assert peak_dbfs(sent.samples) <= -1.0
    assert int(np.max(np.abs(sent.samples.astype(np.int32)))) < 32767


@pytest.mark.parametrize("peak", [1000, 5000, 10_000, 14_602, 20_000, 29_000])
def test_rounding_never_takes_the_peak_past_the_ceiling(peak: int) -> None:
    # Speech quiet enough to be raised to the ceiling, with peaks of either sign.
    samples = words_at(-45)
    samples[SAMPLE_RATE] = peak
    samples[SAMPLE_RATE + 1] = -peak
    clip = Clip("alexa", samples)
    sent, gain = for_transcription(clip, ON | {"target_dbfs": -6, "max_gain_db": 30})
    top = int(np.max(np.abs(sent.samples.astype(np.int32))))
    assert top <= PEAK_CEILING == 29204
    assert peak_dbfs(sent.samples) <= -1.0
    if peak < 29_000:
        assert gain.applied_db > 0


def test_only_the_transcribed_copy_changes() -> None:
    samples = words_at(-38)
    before = samples.copy()
    clip = Clip("alexa", samples)
    judge = Recording()
    judge.judge(clip, ON)
    assert np.array_equal(clip.samples, before)
    assert not np.array_equal(judge.heard[0].samples, before)


def test_a_normalised_verdict_says_so(service: FakeService) -> None:
    clip = Clip("hey_jarvis", words_at(-30))
    sent, _ = for_transcription(clip, ON)
    settings = {"base_url": f"{service.url}/v1", "api_key": KEY, "model": "whisper-1"} | ON
    result = OpenAICompatibleJudge().judge(clip, settings)
    assert result.verdict == "yes"
    assert result.gain_normalized is True
    assert result.gain_applied_db == pytest.approx(10, abs=0.1)
    assert result.detail == f"gain normalised: {result.gain_applied_db:+.2f} dB"
    body = service.requests[0]["body"]
    assert write_wav(sent.samples) in body
    assert write_wav(clip.samples) not in body

    eleven = ElevenLabsJudge(url=f"{service.url}/v1/speech-to-text")
    result = eleven.judge(clip, {"api_key": KEY, "model": "scribe_v3"} | ON)
    assert result.gain_normalized is True
    assert write_wav(sent.samples) in service.requests[-1]["body"]

    # A clip with no speech is stamped as normalised with no gain.
    result = Recording().judge(Clip("alexa", silence()), ON)
    assert (result.gain_normalized, result.gain_applied_db) == (True, 0.0)
    assert result.detail == "gain normalised: +0.00 dB"


def test_the_stamp_reaches_the_parent_in_the_detail() -> None:
    stamped = Gain(normalized=True, applied_db=12.5).stamp(
        JudgeResult("abstain", detail="the service could not read the audio")
    )
    assert stamped.detail == "the service could not read the audio; gain normalised: +12.50 dB"
    wire = Result("i1", "openai-compatible", "openai-compatible+1", stamped, 10).to_wire()
    assert wire["detail"] == stamped.detail
    assert "gain_normalized" not in wire
