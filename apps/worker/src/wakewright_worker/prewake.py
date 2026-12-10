"""The pre-wake slicer: missed wake words in the seconds before a fired clip.

The parent holds a device's last minute of audio in RAM (ADR 0022). When a
wake word fires, it sends a slicer worker the audio from before it, with
the parts not to search masked, and this module finds where someone said
the wake word without the device waking. It returns only where each slice
starts and ends and what was heard there: the parent cuts the audio from
its own copy and stores it as a clip for the judges.

1. Each unmasked region goes through Silero VAD (threshold 0.5,
   300 ms of padding, segments of at most 15 s); a region with no speech
   costs no speech-to-text.
2. Each speech segment is raised towards -20 dBFS (at most +18 dB, peak at
   -1 dBFS; judges/gain.py) and transcribed with timestamps by the Parakeet
   model the `stt` judge already loaded, so no second copy is held.
3. Words are rebuilt from Parakeet's SentencePiece tokens. A word's end is
   its last letter's token time plus 0.24 s, but no later than the next
   word's start or the segment's end.
4. An exact match of the wake word is carved. With `fuzzy`, so is a near
   spelling (edit distance up to 2, at least 4 letters, or two words that
   join to within 1), only within 25 s of the trigger, and tagged as such.
5. Each slice is cut in whole milliseconds (16 samples each, so never a
   fraction of a sample): from 2.85 s before the word's end (no earlier
   than 0.15 s after the previous slice or the region's start) to 0.25 s
   after it (no later than the region's end), kept when 1.0 to 3.1 s long.
   Nothing is padded with silence.

The thresholds and offsets are those the proof of concept measured: 92%
of misses Parakeet could hear were found, with no false slices on the
negative controls. Changing any of them changes VERSION.
"""

from __future__ import annotations

import io
import logging
import re
import wave
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from typing import Any, Protocol, cast

import numpy as np
import numpy.typing as npt

from wakewright_worker.audio import SAMPLE_RATE, Clip, InvalidAudio
from wakewright_worker.judges import normalise_wake_word
from wakewright_worker.judges.gain import for_transcription
from wakewright_worker.models import ModelCache, ModelFile

log = logging.getLogger(__name__)

CAPABILITY = "prewake_slicer"

SILERO_REPO = "istupakov/silero-vad-onnx"
SILERO_REVISION = "97001b57f56c1d04527594beeeafa6f5f21466dc"
# Silero VAD 6.3 (MIT). onnx-asr's own `load_vad("silero")` follows the
# repository's main branch, whose model changed on 2026-12-07; this pin is
# the file the slicer's thresholds were measured with.
SILERO = ModelFile(
    "silero-vad-onnx",
    SILERO_REVISION[:12],
    "silero_vad.onnx",
    f"https://huggingface.co/{SILERO_REPO}/resolve/{SILERO_REVISION}/silero_vad.onnx",
    "f6f4407b41e05e277e7f5cfd9b9ae957b1dfe763c6076a934734c0b448e09b31",
    2204103,
)
# Bump when anything below that can change a slice changes.
LOGIC = 1

VAD_THRESHOLD = 0.5
VAD_PAD_MS = 300
VAD_MAX_SPEECH_S = 15
GAIN = {"normalize_gain": True, "target_dbfs": -20.0, "max_gain_db": 18.0}
MIN_REGION_MS = 500
WORD_END_OFFSET_MS = 240
MIN_WORD_MS = 80
SAME_WORD_MS = 400
FUZZY_WINDOW_MS = 25_000
BEFORE_END_MS = 2850
AFTER_END_MS = 250
GAP_MS = 150
MIN_SLICE_MS = 1000
MAX_SLICE_MS = 3100
# The job's audio is at most the ring's 60 s of pre-roll and 20 s more.
MAX_AUDIO_SECONDS = 90
PER_MS = SAMPLE_RATE // 1000


def version(parakeet_version: str) -> str:
    return f"{parakeet_version}+silero@{SILERO_REVISION[:7]}+slicer+{LOGIC}"


@dataclass(frozen=True)
class Word:
    text: str
    start_ms: int
    end_ms: int


@dataclass(frozen=True)
class Slice:
    start_ms: int
    end_ms: int
    word_end_ms: int
    match: str
    heard: str
    gain_db: float
    vad_threshold: float = VAD_THRESHOLD

    def to_wire(self) -> dict[str, Any]:
        return {
            "startMs": self.start_ms,
            "endMs": self.end_ms,
            "wordEndMs": self.word_end_ms,
            "match": self.match,
            "heard": self.heard[:200],
            "gainDb": round(min(60.0, max(0.0, self.gain_db)), 2),
            "vadThreshold": self.vad_threshold,
        }


class Vad(Protocol):
    def segment_batch(
        self,
        waveforms: npt.NDArray[np.float32],
        waveforms_len: npt.NDArray[np.int64],
        sample_rate: Any,
        **kwargs: float,
    ) -> Any: ...


class TimestampedAsr(Protocol):
    def recognize(self, waveform: npt.NDArray[np.float32], *, sample_rate: Any = ...) -> Any: ...


class Parakeet(Protocol):
    """What the slicer needs from the `stt` judge (judges/stt.py)."""

    version: str

    def timestamped(self) -> TimestampedAsr | None: ...


def read_job_wav(data: bytes) -> npt.NDArray[np.int16]:
    """A slice job's audio: 16 kHz mono PCM16, at most MAX_AUDIO_SECONDS."""
    try:
        with wave.open(io.BytesIO(data), "rb") as w:
            if (w.getnchannels(), w.getsampwidth(), w.getframerate()) != (1, 2, SAMPLE_RATE):
                raise InvalidAudio("expected 16 kHz mono 16-bit PCM")
            if w.getnframes() > MAX_AUDIO_SECONDS * SAMPLE_RATE:
                raise InvalidAudio(f"longer than {MAX_AUDIO_SECONDS} s")
            pcm = w.readframes(w.getnframes())
    except (wave.Error, EOFError) as e:
        raise InvalidAudio(f"not a readable WAV file: {e}") from None
    return np.frombuffer(pcm, dtype="<i2").astype(np.int16)


def regions(duration_ms: int, masks: Iterable[tuple[int, int]]) -> list[tuple[int, int]]:
    """The unmasked parts of [0, duration_ms), each at least MIN_REGION_MS."""
    out: list[tuple[int, int]] = []
    at = 0
    for a, b in sorted(masks):
        if a > at:
            out.append((at, min(a, duration_ms)))
        at = max(at, b)
    if at < duration_ms:
        out.append((at, duration_ms))
    return [(a, b) for a, b in out if b - a >= MIN_REGION_MS]


def words_from(tokens: Sequence[str], times: Sequence[float], offset_ms: int) -> list[Word]:
    """Words from SentencePiece tokens (a word starts at "▁"), normalised like
    the speech-to-text judges' transcripts. Times are each word's first token
    and its last token holding a letter or digit, in ms on the job's clock."""
    raw: list[list[Any]] = []
    for tok, t in zip(tokens, times, strict=False):
        ms = offset_ms + round(float(t) * 1000)
        if tok.startswith(("▁", " ")) or not raw:
            raw.append([tok.lstrip("▁ "), ms, ms])
        else:
            raw[-1][0] += tok
            if re.search(r"[A-Za-z0-9]", tok):
                raw[-1][2] = ms
    out: list[Word] = []
    for text, a, b in raw:
        for piece in re.sub(r"[^a-z0-9\s]", "", str(text).lower().replace("-", " ")).split():
            out.append(Word(piece, int(a), int(b)))
    return out


def edit_distance(a: str, b: str) -> int:
    d = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        prev, d[0] = d[0], i
        for j, cb in enumerate(b, 1):
            prev, d[j] = d[j], min(d[j] + 1, d[j - 1] + 1, prev + (ca != cb))
    return d[-1]


@dataclass(frozen=True)
class Candidate:
    match: str
    heard: str
    word_end_ms: int
    region: tuple[int, int]
    gain_db: float


def matches(
    words: Sequence[Word],
    wake_word: str,
    segment_end_ms: int,
    region: tuple[int, int],
    gain_db: float,
    *,
    fuzzy: bool,
) -> list[Candidate]:
    """Where `words` (one speech segment, in order) hold the wake word."""
    wanted = normalise_wake_word(wake_word).split()
    n = len(wanted)
    if n == 0:
        return []
    joined = "".join(wanted)

    def end_of(k: int) -> int:
        last = words[k].end_ms
        following = words[k + 1].start_ms if k + 1 < len(words) else segment_end_ms
        return min(last + WORD_END_OFFSET_MS, max(following, last + MIN_WORD_MS), segment_end_ms)

    out: list[Candidate] = []
    for i in range(len(words)):
        group = [w.text for w in words[i : i + n]]
        if len(group) == n and group == wanted:
            out.append(Candidate("exact", " ".join(group), end_of(i + n - 1), region, gain_db))
            continue
        if not fuzzy:
            continue
        if len(group) == n and len(joined) >= 4 and edit_distance("".join(group), joined) <= 2:
            out.append(Candidate("fuzzy", " ".join(group), end_of(i + n - 1), region, gain_db))
            continue
        longer = [w.text for w in words[i : i + n + 1]]
        if (
            len(longer) == n + 1
            and len("".join(longer)) <= len(joined) + 2
            and edit_distance("".join(longer), joined) <= 1
        ):
            out.append(Candidate("fuzzy", " ".join(longer), end_of(i + n), region, gain_db))
    return out


def carve(candidates: Iterable[Candidate], trigger_ms: int) -> list[Slice]:
    """Non-overlapping slices in whole ms, earliest first."""
    kept: list[Slice] = []
    last_word_end: int | None = None
    prev_end = -(10**9)
    for c in sorted(candidates, key=lambda c: c.word_end_ms):
        if c.match == "fuzzy" and trigger_ms - c.word_end_ms > FUZZY_WINDOW_MS:
            continue
        if last_word_end is not None and c.word_end_ms - last_word_end < SAME_WORD_MS:
            continue
        start = max(0, c.region[0], c.word_end_ms - BEFORE_END_MS, prev_end + GAP_MS)
        end = min(c.region[1], c.word_end_ms + AFTER_END_MS)
        if not MIN_SLICE_MS <= end - start <= MAX_SLICE_MS:
            continue
        kept.append(Slice(start, end, c.word_end_ms, c.match, c.heard, c.gain_db))
        last_word_end = c.word_end_ms
        prev_end = end
    return kept


class PrewakeSlicer:
    """Silero VAD, pinned, beside the `stt` judge's loaded Parakeet model."""

    def __init__(self, cache: ModelCache, parakeet: Parakeet) -> None:
        self._cache = cache
        self._parakeet = parakeet
        self._vad: Vad | None = None

    @property
    def version(self) -> str:
        return version(self._parakeet.version)

    @property
    def ready(self) -> bool:
        return self._vad is not None and self._parakeet.timestamped() is not None

    def model_files(self) -> list[ModelFile]:
        return [SILERO]

    def prepare(self) -> None:
        """Downloads (once) and loads Silero. The `stt` judge loads Parakeet."""
        import onnx_asr  # noqa: PLC0415 - native libraries load only when used

        path = self._cache.ensure(SILERO)
        # onnx-asr's public Vad protocol leaves out segment_batch, which every
        # VAD it ships (SileroVad here) has.
        self._vad = cast(Vad, onnx_asr.load_vad("silero", path.parent))

    def use(self, vad: Vad) -> None:
        """For tests: a VAD instead of Silero."""
        self._vad = vad

    def slice(
        self,
        samples: npt.NDArray[np.int16],
        *,
        wake_word: str,
        trigger_ms: int,
        masks: Sequence[tuple[int, int]],
        fuzzy: bool,
    ) -> list[Slice]:
        asr = self._parakeet.timestamped()
        if self._vad is None or asr is None:
            raise RuntimeError("the pre-wake slicer was used before prepare()")
        duration_ms = len(samples) // PER_MS
        found: list[Candidate] = []
        for region in regions(duration_ms, masks):
            a, b = region[0] * PER_MS, region[1] * PER_MS
            part = (samples[a:b].astype(np.float32) / 32768.0)[None, :]
            segments = self._vad.segment_batch(
                part,
                np.array([b - a], dtype=np.int64),
                SAMPLE_RATE,
                threshold=VAD_THRESHOLD,
                speech_pad_ms=VAD_PAD_MS,
                max_speech_duration_s=VAD_MAX_SPEECH_S,
            )
            for s, e in next(iter(segments)):
                start, end = a + int(s), a + int(e)
                clip, gain = for_transcription(Clip(wake_word, samples[start:end]), GAIN)
                result = asr.recognize(clip.float32(), sample_rate=SAMPLE_RATE)
                words = words_from(
                    list(result.tokens or []), list(result.timestamps or []), start // PER_MS
                )
                found += matches(
                    words, wake_word, end // PER_MS, region, gain.applied_db, fuzzy=fuzzy
                )
        return carve(found, trigger_ms)
