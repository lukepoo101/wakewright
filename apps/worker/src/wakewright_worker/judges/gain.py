"""Opt-in speech level normalisation for the copy of a clip sent to speech to text.

Speech-to-text models hear quiet speech worse than speech at a normal
level, and a satellite across the room records quietly. A speech-to-text
judge can therefore raise the level of the audio it transcribes, when its
owner turns `normalize_gain` on (off by default, so a judge's verdicts do
not change unless asked):

- The level is the RMS of the speech, not of the clip: the clip is cut
  into 20 ms frames and the loudest fifth of them are measured. The quietest
  fifth are the noise floor. Raising a clip of silence or steady noise is
  how a model is made to hear words that are not there, so a clip gets no
  gain when its loudest frames are below SPEECH_FLOOR_DBFS or are less than
  MIN_CONTRAST_DB above its noise floor.
- The gain is what brings that level to `target_dbfs`, never negative (a
  loud clip is left as it is), at most `max_gain_db`, and small enough that
  the peak stays at or below PEAK_CEILING_DBFS (a whole sample of at most
  PEAK_CEILING after rounding), so no clipping is added.
- Only the in-memory copy handed to the backend changes. The stored clip,
  and every other judge, get the clip as it was recorded.
- The result says it was normalised and by how much (`gain_normalized`,
  `gain_applied_db`, and the same in its detail, which the parent stores).
"""

from __future__ import annotations

import dataclasses
import math
from dataclasses import dataclass

import numpy as np

from wakewright_worker.audio import SAMPLE_RATE, Clip
from wakewright_worker.judges import JudgeResult, Setting, Settings, number_setting

FRAME_SAMPLES = SAMPLE_RATE * 20 // 1000
# The share of frames, loudest first, that are taken as speech; the same
# share, quietest first, is the noise floor.
ACTIVE_SHARE = 0.2
SPEECH_FLOOR_DBFS = -55.0
MIN_CONTRAST_DB = 6.0
PEAK_CEILING_DBFS = -1.0
# The largest sample at or below the ceiling: 29204, -1.0001 dBFS.
PEAK_CEILING = math.floor(32768 * 10 ** (PEAK_CEILING_DBFS / 20))
DEFAULT_TARGET_DBFS = -20.0
DEFAULT_MAX_GAIN_DB = 18.0

SETTINGS = (
    Setting(
        "normalize_gain",
        "Normalise speech level",
        type="boolean",
        default=False,
        help="Raise quiet speech towards the target level before transcribing. Only the copy "
        "sent for transcription changes; silence and steady noise are never raised.",
    ),
    Setting(
        "target_dbfs",
        "Target speech level (dBFS)",
        type="number",
        default=DEFAULT_TARGET_DBFS,
        minimum=-40,
        maximum=-6,
        help="The RMS level of the loudest speech frames after normalising.",
    ),
    Setting(
        "max_gain_db",
        "Maximum gain (dB)",
        type="number",
        default=DEFAULT_MAX_GAIN_DB,
        minimum=0,
        maximum=30,
        help="The most a clip is raised. The peak is also kept at or below -1 dBFS.",
    ),
)


@dataclass(frozen=True)
class Gain:
    """What normalisation did to one clip: on or off, and the gain applied."""

    normalized: bool
    applied_db: float = 0.0

    def stamp(self, result: JudgeResult) -> JudgeResult:
        if not self.normalized:
            return result
        note = f"gain normalised: {self.applied_db:+.2f} dB"
        detail = f"{result.detail}; {note}" if result.detail else note
        return dataclasses.replace(
            result, gain_normalized=True, gain_applied_db=self.applied_db, detail=detail
        )


def _db(power: float) -> float:
    return -math.inf if power <= 0 else 10 * math.log10(power)


def speech_level_dbfs(clip: Clip) -> tuple[float, float]:
    """The RMS level of the clip's loudest frames and of its noise floor, in
    dBFS; -inf for both when the clip is empty."""
    if clip.samples.size == 0:
        return -math.inf, -math.inf
    x = clip.float32().astype(np.float64)
    n = max(1, len(x) // FRAME_SAMPLES)
    frames = x[: n * FRAME_SAMPLES].reshape(n, -1) if len(x) >= FRAME_SAMPLES else x[None, :]
    power = np.sort(np.mean(frames**2, axis=1))
    k = max(1, round(len(power) * ACTIVE_SHARE))
    return _db(float(np.mean(power[-k:]))), _db(float(np.mean(power[:k])))


def gain_db(clip: Clip, target_dbfs: float, max_gain_db: float) -> float:
    """The gain to apply, in dB, rounded down to 0.01 dB; 0 when the clip has
    no speech or a setting is not a finite number."""
    if not (math.isfinite(target_dbfs) and math.isfinite(max_gain_db)):
        return 0.0
    speech, floor = speech_level_dbfs(clip)
    if not (speech >= SPEECH_FLOOR_DBFS and speech - floor >= MIN_CONTRAST_DB):
        return 0.0
    peak = int(np.max(np.abs(clip.samples.astype(np.int32))))
    if peak == 0:
        return 0.0
    # Against PEAK_CEILING less half a sample, so that rounding the scaled
    # peak to a whole sample cannot take it past the ceiling.
    headroom = 20 * math.log10((PEAK_CEILING - 0.5) / peak)
    gain = min(target_dbfs - speech, max_gain_db, headroom)
    return max(0.0, math.floor(gain * 100) / 100)


def for_transcription(clip: Clip, settings: Settings) -> tuple[Clip, Gain]:
    """The clip to transcribe, and the gain applied to it. With
    `normalize_gain` off this is the clip itself, untouched."""
    if settings.get("normalize_gain") is not True:
        return clip, Gain(normalized=False)
    target = number_setting(settings, "target_dbfs", DEFAULT_TARGET_DBFS)
    limit = number_setting(settings, "max_gain_db", DEFAULT_MAX_GAIN_DB)
    db = gain_db(clip, target, limit)
    if db == 0:
        return clip, Gain(normalized=True)
    scaled = np.rint(clip.samples.astype(np.float64) * 10 ** (db / 20))
    louder = Clip(clip.wake_word, scaled.clip(-32768, 32767).astype(np.int16))
    return louder, Gain(normalized=True, applied_db=db)
