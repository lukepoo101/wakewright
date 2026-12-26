"""The job loop: claim, fetch audio, judge, post results, repeat.

- Judge types are prepared (models loaded, downloaded on first use) before
  the worker offers them. A type that fails to prepare is left out of claims
  and retried with backoff, so one broken model does not stop the others.
- Each job names the judges (instances the owner configured on the parent)
  to run on its clip, with their settings; a type can run several.
- When the parent cannot be reached, or refuses the worker, the loop waits
  with exponential backoff and jitter (1 s doubling to 60 s), then retries.
- A judge that raises `TemporaryFailure` (rate limited, quota, network, a
  refused key) is reported as failed: the parent records no vote, pauses
  the judge and retries later. The worker skips that judge for the rest of
  the claim, so a dead service costs one request, not one per clip.
- A judge that raises anything else on a clip is reported as `abstain`
  with the error in `detail`, so the clip is not handed out again and again.
- `stop` (set by SIGTERM or Ctrl+C) ends the loop after the job in hand is
  posted; jobs claimed but not started are left to their leases.
- With the `stt` judge ready, the pre-wake slicer (prewake.py) is prepared
  too, and the worker offers the `prewake_slicer` capability. The parent
  sends slice jobs only when it has no clip to judge. A slice job's audio is
  held in memory only, never logged, and dropped once its offsets are sent.
"""

from __future__ import annotations

import logging
import random
import threading
import time
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Protocol

import numpy as np
import numpy.typing as npt

from wakewright_worker.audio import Clip, InvalidAudio, read_wav
from wakewright_worker.client import (
    Failure,
    Gone,
    Job,
    JobJudge,
    LeaseLost,
    NotEnabled,
    ParentClient,
    ParentError,
    ProtocolMismatch,
    Result,
    SliceJob,
    TypeOffer,
    Unauthorised,
    Unreachable,
)
from wakewright_worker.judges import JudgeResult, JudgeType, TemporaryFailure
from wakewright_worker.prewake import CAPABILITY, Slice, read_job_wav

log = logging.getLogger(__name__)

BACKOFF_START = 1.0
BACKOFF_MAX = 60.0
PREPARE_RETRY_MAX = 600.0
POST_ATTEMPTS = 4


class Interrupted(BaseException):
    """Raised by the signal handler to break out of an idle long poll."""


def backoff(attempt: int, start: float = BACKOFF_START, cap: float = BACKOFF_MAX) -> float:
    """Full-jitter exponential backoff: a random wait up to start * 2^attempt."""
    ceiling = min(cap, start * 2 ** max(0, attempt))
    return random.uniform(ceiling / 2, ceiling)  # noqa: S311 - not for security


# The judge type the slicer borrows its model from.
SLICER_NEEDS = "stt"


class Slicer(Protocol):
    """The pre-wake slicer as the loop uses it (prewake.PrewakeSlicer)."""

    @property
    def version(self) -> str: ...

    @property
    def ready(self) -> bool: ...

    def prepare(self) -> None: ...

    def slice(
        self,
        samples: npt.NDArray[np.int16],
        *,
        wake_word: str,
        trigger_ms: int,
        masks: Sequence[tuple[int, int]],
        fuzzy: bool,
    ) -> list[Slice]: ...


@dataclass
class _Pending:
    judge: JudgeType
    failures: int = 0
    next_try: float = 0.0


@dataclass
class Stats:
    claims: int = 0
    jobs: int = 0
    results: int = 0
    abstained: int = 0
    failed: int = 0
    lease_lost: int = 0
    slice_jobs: int = 0
    slices: int = 0
    errors: list[str] = field(default_factory=list[str])


class Worker:
    def __init__(
        self,
        client: ParentClient,
        judges: Sequence[JudgeType],
        *,
        batch: int = 8,
        wait_seconds: int = 25,
        stop: threading.Event | None = None,
        heartbeat: Path | None = None,
        clock: Callable[[], float] = time.monotonic,
        slicer: Slicer | None = None,
    ) -> None:
        self.client = client
        self.batch = batch
        self.wait_seconds = wait_seconds
        self.stop = stop or threading.Event()
        self.heartbeat = heartbeat
        self.clock = clock
        self.ready: dict[str, JudgeType] = {}
        self.pending: dict[str, _Pending] = {j.id: _Pending(j) for j in judges}
        # Judges (instances) that failed temporarily during this claim.
        self.failing: set[str] = set()
        # True while the loop only waits (long poll or backoff), so a signal
        # may interrupt it; False while a job is being judged or posted.
        self.idle = False
        self.stats = Stats()
        self._failures = 0
        self._connected = False
        self.slicer = slicer
        self._slicer_failures = 0
        self._slicer_next_try = 0.0
        self._slicer_ready = False

    # -- judges ---------------------------------------------------------------

    def prepare_due(self) -> None:
        now = self.clock()
        for name, p in list(self.pending.items()):
            if self.stop.is_set() or p.next_try > now:
                continue
            started = time.monotonic()
            try:
                p.judge.prepare()
            except Exception as e:  # noqa: BLE001 - any failure means "not ready yet"
                p.failures += 1
                delay = backoff(p.failures, start=10.0, cap=PREPARE_RETRY_MAX)
                p.next_try = self.clock() + delay
                log.error(
                    "judge could not be prepared; retrying later",
                    extra={
                        "judge": name,
                        "error": f"{e.__class__.__name__}: {e}",
                        "retryIn": round(delay),
                    },
                )
                continue
            del self.pending[name]
            self.ready[name] = p.judge
            log.info(
                "judge ready",
                extra={
                    "judge": name,
                    "version": p.judge.version,
                    "seconds": round(time.monotonic() - started, 1),
                },
            )

        self._prepare_slicer()

    def _prepare_slicer(self) -> None:
        if (
            self.slicer is None
            or self._slicer_ready
            or SLICER_NEEDS not in self.ready
            or self.stop.is_set()
            or self._slicer_next_try > self.clock()
        ):
            return
        try:
            self.slicer.prepare()
        except Exception as e:  # noqa: BLE001 - any failure means "not ready yet"
            self._slicer_failures += 1
            delay = backoff(self._slicer_failures, start=10.0, cap=PREPARE_RETRY_MAX)
            self._slicer_next_try = self.clock() + delay
            log.error(
                "the pre-wake slicer could not be prepared; retrying later",
                extra={"error": f"{e.__class__.__name__}: {e}", "retryIn": round(delay)},
            )
            return
        self._slicer_ready = self.slicer.ready
        if self._slicer_ready:
            log.info("pre-wake slicer ready", extra={"version": self.slicer.version})

    def offers(self) -> list[TypeOffer]:
        return [offer(t) for t in self.ready.values()]

    def capabilities(self) -> list[str]:
        """`prewake_slicer` once Silero and the `stt` judge's model are loaded."""
        ok = self.slicer is not None and self._slicer_ready and SLICER_NEEDS in self.ready
        return [CAPABILITY] if ok else []

    # -- loop -----------------------------------------------------------------

    def _wait(self, seconds: float) -> None:
        self.idle = True
        try:
            self.stop.wait(seconds)
        finally:
            self.idle = False

    def _beat(self) -> None:
        if self.heartbeat is not None:
            try:
                self.heartbeat.touch()
            except OSError:
                log.debug("cannot write the heartbeat file", extra={"path": str(self.heartbeat)})

    def run(self, *, once: bool = False) -> int:
        """Run until stopped. With `once`, make one claim, judge what it
        returns and exit: 0 on success, 1 if the parent could not be used."""
        log.info(
            "worker starting",
            extra={"judges": sorted(self.pending), "batch": self.batch, "once": once},
        )
        try:
            while not self.stop.is_set():
                self._beat()
                self.prepare_due()
                if not self.ready:
                    if once:
                        log.error("no judge could be prepared")
                        return 1
                    self._wait(
                        min((p.next_try for p in self.pending.values()), default=10.0)
                        - self.clock()
                    )
                    continue
                ok = self.cycle(once=once)
                if once:
                    return 0 if ok else 1
        except Interrupted:
            pass
        log.info("worker stopped", extra={"jobs": self.stats.jobs, "results": self.stats.results})
        return 0

    def cycle(self, *, once: bool = False) -> bool:
        """One claim and the jobs it returns. False when the parent could not
        be used (the backoff has already been waited unless `once`)."""
        try:
            self.idle = True
            try:
                claim = self.client.claim(
                    self.offers(), self.batch, self.wait_seconds, self.capabilities()
                )
            finally:
                self.idle = False
        except (Unreachable, NotEnabled, Unauthorised, ProtocolMismatch, ParentError) as e:
            self._failures += 1
            refused = not isinstance(e, Unreachable)
            delay = BACKOFF_MAX if refused else backoff(self._failures)
            level = logging.ERROR if refused or self._connected else logging.WARNING
            log.log(level, "cannot claim jobs", extra={"error": str(e), "retryIn": round(delay, 1)})
            self._connected = False
            self.stats.errors.append(str(e))
            if not once:
                self._wait(delay)
            return False
        if not self._connected:
            log.info("connected to the parent", extra={"judges": [o.id for o in self.offers()]})
            self._connected = True
        self._failures = 0
        self.stats.claims += 1
        self.failing.clear()
        for job in claim.jobs:
            if self.stop.is_set():
                log.info(
                    "stopping; unstarted jobs return when their lease ends", extra={"job": job.id}
                )
                break
            self.process(job)
            self._beat()
        for sj in claim.slices:
            if self.stop.is_set():
                break
            self.process_slices(sj)
            self._beat()
        return True

    # -- one job --------------------------------------------------------------

    def process(self, job: Job) -> None:
        if _expired(job.lease_expires_at):
            log.warning("lease expired before the job started; skipping", extra={"job": job.id})
            return
        started = time.monotonic()
        try:
            audio = self.client.audio(job.clip_id)
        except Gone as e:
            log.warning("clip audio is gone; skipping", extra={"job": job.id, "error": str(e)})
            return
        except ParentError as e:
            log.warning(
                "cannot fetch clip audio; it returns when the lease ends",
                extra={"job": job.id, "error": str(e)},
            )
            return

        todo = [j for j in job.judges if j.type in self.ready and j.instance not in self.failing]
        skipped = sorted({j.type for j in job.judges} - set(self.ready))
        if skipped:
            log.warning(
                "job asks for judge types this worker does not have ready",
                extra={"job": job.id, "types": skipped},
            )
        results: list[Result] = []
        try:
            clip = Clip(job.wake_word, read_wav(audio))
        except InvalidAudio as e:
            for j in todo:
                t = self.ready[j.type]
                results.append(
                    Result(
                        j.instance,
                        t.id,
                        t.version,
                        JudgeResult("abstain", detail=f"invalid audio: {e}"),
                        0,
                    )
                )
        else:
            for j in todo:
                if j.instance in self.failing:
                    continue
                results.append(self.run_judge(self.ready[j.type], j, clip, job))

        if results:
            self.post(job, results)
        self.stats.jobs += 1
        log.info(
            "judged clip",
            extra={
                "job": job.id,
                "clip": job.clip_id,
                "wakeWord": job.wake_word,
                "verdicts": {
                    r.instance: "failed" if isinstance(r.result, Failure) else r.result.verdict
                    for r in results
                },
                "ms": round(1000 * (time.monotonic() - started)),
            },
        )

    def process_slices(self, job: SliceJob) -> None:
        """Finds missed wake words in one slice job's audio and sends only
        their offsets. Nothing heard is logged."""
        if self.slicer is None or not self._slicer_ready:
            return
        if _expired(job.lease_expires_at):
            log.warning("slice lease expired before the job started", extra={"job": job.id})
            return
        started = time.monotonic()
        try:
            samples = read_job_wav(self.client.slice_audio(job.id))
        except (ParentError, InvalidAudio) as e:
            log.warning(
                "cannot fetch pre-wake audio; skipping", extra={"job": job.id, "error": str(e)}
            )
            return
        try:
            slices = self.slicer.slice(
                samples,
                wake_word=job.wake_word,
                trigger_ms=job.trigger_ms,
                masks=job.masks,
                fuzzy=job.fuzzy,
            )
        except Exception as e:  # noqa: BLE001 - a bad job must not stop the loop
            # The error's type only: never the audio or a transcript.
            log.error(
                "the pre-wake slicer failed; the job returns when its lease ends",
                extra={"job": job.id, "error": e.__class__.__name__},
            )
            return
        finally:
            samples.fill(0)
        if self.post_slices(job, self.slicer.version, slices):
            self.stats.slice_jobs += 1
            self.stats.slices += len(slices)
            log.info(
                "sliced pre-wake audio",
                extra={
                    "job": job.id,
                    "slices": len(slices),
                    "ms": round(1000 * (time.monotonic() - started)),
                },
            )

    def post_slices(self, job: SliceJob, version: str, slices: list[Slice]) -> bool:
        for attempt in range(POST_ATTEMPTS):
            try:
                self.client.post_slices(job.id, version, slices)
            except (LeaseLost, Gone) as e:
                self.stats.lease_lost += 1
                log.warning(
                    "slices not accepted: the lease was lost",
                    extra={"job": job.id, "error": str(e)},
                )
                return False
            except Unreachable as e:
                if attempt + 1 == POST_ATTEMPTS or self.stop.is_set():
                    log.error("could not post slices", extra={"job": job.id, "error": str(e)})
                    return False
                self.stop.wait(backoff(attempt))
                continue
            except ParentError as e:
                log.error("slices refused", extra={"job": job.id, "error": str(e)})
                return False
            return True
        return False

    def run_judge(self, judge_type: JudgeType, judge: JobJudge, clip: Clip, job: Job) -> Result:
        t0 = time.perf_counter()
        result: JudgeResult | Failure
        try:
            result = judge_type.judge(clip, judge.settings)
        except TemporaryFailure as e:
            self.failing.add(judge.instance)
            self.stats.failed += 1
            # The message is the type's own and must hold no secret; the
            # settings are never logged.
            log.warning(
                "judge cannot answer now; the parent retries it later",
                extra={
                    "type": judge_type.id,
                    "instance": judge.instance,
                    "job": job.id,
                    "reason": e.reason,
                    "error": e.message,
                },
            )
            result = Failure(e.message, e.reason, e.retry_after)
        except Exception as e:
            log.exception(
                "judge crashed on a clip",
                extra={"type": judge_type.id, "instance": judge.instance, "job": job.id},
            )
            result = JudgeResult(
                "abstain", detail=f"judge error: {e.__class__.__name__}: {e}"[:500]
            )
        ms = round(1000 * (time.perf_counter() - t0))
        if isinstance(result, JudgeResult) and result.verdict == "abstain":
            self.stats.abstained += 1
        return Result(judge.instance, judge_type.id, judge_type.version, result, ms)

    def post(self, job: Job, results: list[Result]) -> None:
        for attempt in range(POST_ATTEMPTS):
            try:
                self.client.post_results(job.id, results)
            except (LeaseLost, Gone) as e:
                self.stats.lease_lost += 1
                log.warning(
                    "results not accepted: the lease was lost",
                    extra={"job": job.id, "error": str(e)},
                )
                return
            except Unreachable as e:
                if attempt + 1 == POST_ATTEMPTS or self.stop.is_set():
                    log.error(
                        "could not post results; the clip returns when its lease ends",
                        extra={"job": job.id, "error": str(e)},
                    )
                    return
                self.stop.wait(backoff(attempt))
                continue
            except ParentError as e:
                log.error("results refused", extra={"job": job.id, "error": str(e)})
                return
            self.stats.results += len(results)
            return


def offer(t: JudgeType) -> TypeOffer:
    return TypeOffer(
        id=t.id,
        version=t.version,
        name=t.name,
        kind=t.kind,
        description=t.description,
        external=t.external,
        wake_words=spellings(t.wake_words),
        settings=[s.to_wire() for s in t.settings],
    )


def spellings(wake_words: frozenset[str] | None) -> list[str] | None:
    """The wake words to offer. Devices write two-word wake words with a
    space or an underscore ("hey jarvis", "hey_jarvis"). The parent ignores
    the difference, but parents up to 0.8 matched the name exactly, so offer
    both."""
    if wake_words is None:
        return None
    return sorted({form for w in wake_words for form in (w, w.replace(" ", "_"))})


def _expired(lease_expires_at: str) -> bool:
    try:
        expires = datetime.fromisoformat(lease_expires_at)
    except ValueError:
        return False
    if expires.tzinfo is None:
        expires = expires.replace(tzinfo=UTC)
    return expires <= datetime.now(UTC)
