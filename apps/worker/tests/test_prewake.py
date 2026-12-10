"""The pre-wake slicer with a fake VAD and a fake timestamped Parakeet, and
the loop's slice jobs against the fake parent. No model is loaded."""

from __future__ import annotations

import threading
from collections.abc import Iterator, Sequence
from dataclasses import dataclass, field
from typing import Any

import numpy as np
import numpy.typing as npt
import pytest
from fakes import TOKEN, FakeJudge, FakeParent, FakeSliceJob

from wakewright_worker import loop
from wakewright_worker.audio import SAMPLE_RATE, InvalidAudio, write_wav
from wakewright_worker.client import ParentClient
from wakewright_worker.judges.stt import ParakeetJudge
from wakewright_worker.loop import Worker
from wakewright_worker.models import ModelCache
from wakewright_worker.prewake import (
    CAPABILITY,
    SILERO,
    Candidate,
    PrewakeSlicer,
    Slice,
    Word,
    carve,
    edit_distance,
    matches,
    read_job_wav,
    regions,
    version,
    words_from,
)

PER_MS = SAMPLE_RATE // 1000


# -- the pure steps -------------------------------------------------------------


def test_silero_is_pinned_by_revision_size_and_hash() -> None:
    assert SILERO.url == (
        "https://huggingface.co/istupakov/silero-vad-onnx/resolve/"
        "97001b57f56c1d04527594beeeafa6f5f21466dc/silero_vad.onnx"
    )
    assert SILERO.size == 2204103
    assert SILERO.sha256 == "f6f4407b41e05e277e7f5cfd9b9ae957b1dfe763c6076a934734c0b448e09b31"
    assert version(ParakeetJudge.version) == f"{ParakeetJudge.version}+silero@97001b5+slicer+1"


def test_regions_are_the_unmasked_parts_of_half_a_second_or_more() -> None:
    assert regions(10_000, []) == [(0, 10_000)]
    assert regions(10_000, [(2_000, 3_000), (2_500, 4_000), (9_700, 10_000)]) == [
        (0, 2_000),
        (4_000, 9_700),
    ]
    assert regions(10_000, [(0, 1_000), (1_300, 9_000)]) == [(9_000, 10_000)]
    assert regions(10_000, [(0, 10_000)]) == []


def test_words_from_sentencepiece_tokens() -> None:
    tokens = ["▁Hey", "▁A", "lex", "a", ",", "▁lights", "▁on", "."]
    times = [0.10, 0.50, 0.60, 0.72, 0.74, 1.00, 1.30, 1.36]
    assert words_from(tokens, times, 2_000) == [
        Word("hey", 2_100, 2_100),
        Word("alexa", 2_500, 2_720),
        Word("lights", 3_000, 3_000),
        Word("on", 3_300, 3_300),
    ]


def test_edit_distance() -> None:
    assert edit_distance("alexa", "alexa") == 0
    assert edit_distance("alexis", "alexa") == 2
    assert edit_distance("alexander", "alexa") == 4


def test_exact_matches_end_240_ms_after_the_last_letter_capped_by_the_next_word() -> None:
    words = [Word("alexa", 1_000, 1_300), Word("lights", 1_400, 1_600), Word("alexa", 5_000, 5_300)]
    found = matches(words, "Alexa", 6_000, (0, 8_000), 3.5, fuzzy=False)
    assert [(c.match, c.word_end_ms) for c in found] == [("exact", 1_400), ("exact", 5_540)]
    # Two-word wake words match as consecutive words.
    two = [Word("hey", 100, 200), Word("jarvis", 300, 600)]
    assert [c.heard for c in matches(two, "hey_jarvis", 2_000, (0, 2_000), 0, fuzzy=False)] == [
        "hey jarvis"
    ]


def test_fuzzy_needs_the_flag_and_covers_near_and_split_spellings() -> None:
    words = [Word("alexis", 1_000, 1_300), Word("a", 3_000, 3_000), Word("lexa", 3_100, 3_300)]
    assert matches(words, "alexa", 9_000, (0, 9_000), 0, fuzzy=False) == []
    found = matches(words, "alexa", 9_000, (0, 9_000), 0, fuzzy=True)
    assert [(c.match, c.heard, c.word_end_ms) for c in found] == [
        ("fuzzy", "alexis", 1_540),
        ("fuzzy", "a lexa", 3_540),
        ("fuzzy", "lexa", 3_540),
    ]
    # The split word and its second half are one word: one slice.
    assert [s.heard for s in carve(found, 9_000)] == ["alexis", "a lexa"]
    # Confusables beyond the distances are not carved.
    far = [Word("alexander", 0, 500), Word("relax", 1_000, 1_300), Word("election", 2_000, 2_400)]
    assert matches(far, "alexa", 9_000, (0, 9_000), 0, fuzzy=True) == []


def cand(end: int, match: str = "exact", region: tuple[int, int] = (0, 60_000)) -> Candidate:
    return Candidate(match, "alexa", end, region, 0.0)


def test_slices_are_whole_ms_non_overlapping_and_1_to_3_1_s() -> None:
    slices = carve([cand(10_000), cand(12_000), cand(12_200), cand(40_000)], 45_000)
    assert [(s.start_ms, s.end_ms, s.word_end_ms) for s in slices] == [
        (7_150, 10_250, 10_000),
        (10_400, 12_250, 12_000),  # starts 150 ms after the previous slice
        (37_150, 40_250, 40_000),  # 12_200 was the same word heard twice
    ]
    for s in slices:
        assert 1_000 <= s.end_ms - s.start_ms <= 3_100
        assert isinstance(s.start_ms, int)
        assert isinstance(s.end_ms, int)
    # Exactly 2.85 + 0.25 s is allowed: whole ms never round past 3.1 s.
    assert carve([cand(5_000)], 9_000)[0].end_ms - carve([cand(5_000)], 9_000)[0].start_ms == 3_100


def test_slices_stay_inside_their_region_and_never_pad() -> None:
    # The region ends 100 ms after the word: the slice ends there.
    assert carve([cand(5_000, region=(1_000, 5_100))], 9_000)[0].end_ms == 5_100
    # The region starts 0.7 s before the word end: too short, dropped.
    assert carve([cand(5_000, region=(4_300, 9_000))], 9_000) == []
    # 1.2 s before: kept, starting at the region.
    assert carve([cand(5_000, region=(3_800, 9_000))], 9_000)[0].start_ms == 3_800
    # Near the audio's start the slice is shorter, not padded.
    first = carve([cand(1_500)], 9_000)[0]
    assert (first.start_ms, first.end_ms) == (0, 1_750)


def test_fuzzy_only_within_25_s_of_the_trigger() -> None:
    assert carve([cand(10_000, "fuzzy")], 36_000) == []
    assert len(carve([cand(10_000, "fuzzy")], 35_000)) == 1
    assert len(carve([cand(10_000, "exact")], 60_000)) == 1


def test_read_job_wav_allows_long_audio_but_not_too_long() -> None:
    assert len(read_job_wav(write_wav(np.zeros(50 * SAMPLE_RATE, dtype=np.int16)))) == 800_000
    with pytest.raises(InvalidAudio):
        read_job_wav(write_wav(np.zeros(91 * SAMPLE_RATE, dtype=np.int16)))
    with pytest.raises(InvalidAudio):
        read_job_wav(b"RIFF nope")


# -- the slicer with fakes ------------------------------------------------------


@dataclass
class FakeVad:
    """Speech wherever the audio is not silent, in whole 100 ms blocks,
    padded like Silero by speech_pad_ms."""

    calls: list[tuple[int, dict[str, float]]] = field(default_factory=list[Any])

    def segment_batch(
        self,
        waveforms: npt.NDArray[np.float32],
        waveforms_len: npt.NDArray[np.int64],
        sample_rate: Any,
        **kwargs: float,
    ) -> Iterator[Iterator[tuple[int, int]]]:
        x = waveforms[0][: int(waveforms_len[0])]
        self.calls.append((len(x), kwargs))
        block = SAMPLE_RATE // 10
        loud = [bool(np.abs(x[i : i + block]).max() > 0.001) for i in range(0, len(x), block)]
        segments: list[tuple[int, int]] = []
        for i, on in enumerate(loud):
            if on and (i == 0 or not loud[i - 1]):
                segments.append((i * block, i * block))
            if on:
                segments[-1] = (segments[-1][0], min(len(x), (i + 1) * block))
        pad = int(kwargs.get("speech_pad_ms", 0)) * SAMPLE_RATE // 1000
        padded = [(max(0, a - pad), min(len(x), b + pad)) for a, b in segments]
        return iter([iter(padded)])


@dataclass
class Heard:
    tokens: list[str]
    timestamps: list[float]


@dataclass
class FakeAsr:
    """Hears "alexa" in every segment, its last letter 0.3 s before the end."""

    seen: list[float] = field(default_factory=list[float])

    def recognize(self, waveform: npt.NDArray[np.float32], *, sample_rate: Any = 16_000) -> Heard:
        seconds = len(waveform) / SAMPLE_RATE
        self.seen.append(float(np.abs(waveform).max()))
        return Heard(["▁A", "lex", "a"], [max(0.0, seconds - 0.6), seconds - 0.45, seconds - 0.3])


class FakeParakeet:
    version = "parakeet-fake+1"

    def __init__(self) -> None:
        self.asr = FakeAsr()

    def timestamped(self) -> FakeAsr:
        return self.asr


def audio_with_speech(seconds: float, *speech: tuple[float, float]) -> npt.NDArray[np.int16]:
    x = np.zeros(round(seconds * SAMPLE_RATE), dtype=np.int16)
    rng = np.random.default_rng(1)
    for a, b in speech:
        i, j = round(a * SAMPLE_RATE), round(b * SAMPLE_RATE)
        x[i:j] = (rng.standard_normal(j - i) * 300).astype(np.int16)
    return x


def slicer(tmp_path: Any) -> tuple[PrewakeSlicer, FakeVad, FakeParakeet]:
    parakeet = FakeParakeet()
    s = PrewakeSlicer(ModelCache(tmp_path), parakeet)
    vad = FakeVad()
    s.use(vad)
    return s, vad, parakeet


def test_finds_speech_skips_masks_and_cuts_slices(tmp_path: Any) -> None:
    s, vad, parakeet = slicer(tmp_path)
    x = audio_with_speech(30.0, (5.0, 6.0), (12.0, 13.0), (20.0, 21.0))
    found = s.slice(x, wake_word="alexa", trigger_ms=31_500, masks=[(11_000, 14_000)], fuzzy=False)
    # The masked speech at 12-13 s is never sent to speech to text.
    assert len(parakeet.asr.seen) == 2
    # Segments are padded by 300 ms; Parakeet's last letter is 0.3 s before
    # each segment's end, so the word ends 240 ms after it.
    assert [(f.start_ms, f.end_ms, f.word_end_ms, f.match) for f in found] == [
        (3_390, 6_490, 6_240, "exact"),
        (18_390, 21_490, 21_240, "exact"),
    ]
    # VAD ran on each unmasked region with the measured settings.
    assert [c[1] for c in vad.calls] == [
        {"threshold": 0.5, "speech_pad_ms": 300, "max_speech_duration_s": 15}
    ] * 2
    # The quiet speech was raised before transcription (-20 dBFS target).
    assert all(level > 300 / 32768 for level in parakeet.asr.seen)
    assert all(f.gain_db > 0 for f in found)
    for f in found:
        assert f.to_wire()["vadThreshold"] == 0.5


def test_no_speech_means_no_speech_to_text(tmp_path: Any) -> None:
    s, _, parakeet = slicer(tmp_path)
    assert (
        s.slice(
            audio_with_speech(20.0), wake_word="alexa", trigger_ms=21_500, masks=[], fuzzy=False
        )
        == []
    )
    assert parakeet.asr.seen == []


def test_unprepared_slicer_refuses(tmp_path: Any) -> None:
    s = PrewakeSlicer(ModelCache(tmp_path), FakeParakeet())
    assert not s.ready
    with pytest.raises(RuntimeError):
        s.slice(audio_with_speech(5.0), wake_word="alexa", trigger_ms=6_500, masks=[], fuzzy=False)


# -- the loop ---------------------------------------------------------------------


@pytest.fixture
def parent() -> Iterator[FakeParent]:
    p = FakeParent().serve()
    yield p
    p.shutdown()


@pytest.fixture(autouse=True)
def fast_backoff(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(loop, "backoff", lambda attempt, start=0, cap=0: 0.05)
    monkeypatch.setattr(loop, "BACKOFF_MAX", 0.05)


@dataclass
class FakeSlicer:
    """The loop's view of the slicer, with a set answer."""

    answer: list[Slice] = field(default_factory=list[Slice])
    prepare_failures: int = 0
    prepared: bool = False
    seen: list[dict[str, Any]] = field(default_factory=list[dict[str, Any]])
    version: str = "parakeet-fake+1+silero@97001b5+slicer+1"

    @property
    def ready(self) -> bool:
        return self.prepared

    def prepare(self) -> None:
        if self.prepare_failures > 0:
            self.prepare_failures -= 1
            raise RuntimeError("download failed")
        self.prepared = True

    def slice(
        self,
        samples: npt.NDArray[np.int16],
        *,
        wake_word: str,
        trigger_ms: int,
        masks: Sequence[tuple[int, int]],
        fuzzy: bool,
    ) -> list[Slice]:
        self.seen.append(
            {
                "samples": len(samples),
                "wake_word": wake_word,
                "trigger_ms": trigger_ms,
                "masks": list(masks),
                "fuzzy": fuzzy,
            }
        )
        return self.answer


def run_until(worker: Worker, parent: FakeParent, predicate: Any) -> None:
    t = threading.Thread(target=worker.run, daemon=True)
    t.start()
    try:
        assert parent.wait_for(predicate)
    finally:
        worker.stop.set()
        t.join(10)
        assert not t.is_alive()


def test_offers_the_capability_and_posts_only_offsets(parent: FakeParent) -> None:
    audio = write_wav(np.ones(20 * SAMPLE_RATE, dtype=np.int16))
    parent.add_slices(FakeSliceJob("s1", audio, "Alexa", 21_500, [(0, 4_000)]))
    found = Slice(5_000, 8_100, 7_850, "exact", "alexa", 6.5)
    fake = FakeSlicer(answer=[found])
    client = ParentClient(parent.url, TOKEN, "test-worker")
    w = Worker(client, [FakeJudge("stt")], wait_seconds=1, slicer=fake)
    run_until(w, parent, lambda p: "s1" in p.slice_results)
    assert parent.claims[0]["capabilities"] == [CAPABILITY]
    assert fake.seen == [
        {
            "samples": 20 * SAMPLE_RATE,
            "wake_word": "Alexa",
            "trigger_ms": 21_500,
            "masks": [(0, 4_000)],
            "fuzzy": False,
        }
    ]
    assert parent.slice_results["s1"] == {
        "slicerVersion": fake.version,
        "slices": [
            {
                "startMs": 5_000,
                "endMs": 8_100,
                "wordEndMs": 7_850,
                "match": "exact",
                "heard": "alexa",
                "gainDb": 6.5,
                "vadThreshold": 0.5,
            }
        ],
    }
    assert w.stats.slice_jobs == 1


def test_no_capability_without_the_stt_judge_or_a_prepared_slicer(parent: FakeParent) -> None:
    client = ParentClient(parent.url, TOKEN, "test-worker")
    without_stt = Worker(client, [FakeJudge("other")], wait_seconds=1, slicer=FakeSlicer())
    without_stt.prepare_due()
    assert without_stt.capabilities() == []
    failing = FakeSlicer(prepare_failures=1)
    now = [0.0]
    w = Worker(client, [FakeJudge("stt")], wait_seconds=1, slicer=failing, clock=lambda: now[0])
    w.prepare_due()
    assert w.capabilities() == []
    now[0] = 1_000.0  # past the retry backoff
    w.prepare_due()
    assert w.capabilities() == [CAPABILITY]
