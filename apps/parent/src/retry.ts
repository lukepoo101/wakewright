// Implicit retries: a likely missed wake word, read from what the person did
// next rather than from the judges. When a device does not wake, people say
// the wake word again at once. So a clip the device did not act on, or that
// the judges could not call (a near miss, or an uncertain outcome), followed
// shortly on the same device and wake word by a fired clip the judges say
// yes to, was probably a first attempt the device missed.
//
// Derived when clips are read, from stored clips and outcomes: nothing is
// stored, so changing a weight or the rule changes it with the outcomes.

import type { CaptureReason } from "./db/clips.ts";
import type { Outcome } from "./outcome.ts";

/** The retry must come at least this long after the clip... */
export const RETRY_MIN_MS = 1_000;
/** ...and at most this long. */
export const RETRY_MAX_MS = 8_000;

export interface RetryClip {
  id: string;
  deviceId: string;
  wakeWord: string;
  capturedAt: string;
  kind: CaptureReason;
  outcome: Outcome;
}

/**
 * Whether a clip could be a missed first attempt: a near miss, a pre-wake
 * miss (the device did not act on either), or uncertain.
 */
export function couldBeMissed(clip: Pick<RetryClip, "kind" | "outcome">): boolean {
  return clip.kind !== "fired" || clip.outcome === "uncertain";
}

/** Whether `later` is a retry that succeeded after `clip`. */
export function isRetryOf(clip: RetryClip, later: RetryClip): boolean {
  if (later.id === clip.id || later.kind !== "fired" || later.outcome !== "yes") return false;
  if (later.deviceId !== clip.deviceId) return false;
  if (later.wakeWord.toLowerCase() !== clip.wakeWord.toLowerCase()) return false;
  const gap = Date.parse(later.capturedAt) - Date.parse(clip.capturedAt);
  return gap >= RETRY_MIN_MS && gap <= RETRY_MAX_MS;
}

/**
 * Whether `clip` is an implicit retry miss: it could be a missed attempt and
 * one of `others` is a successful retry of it.
 */
export function implicitRetryMiss(clip: RetryClip, others: readonly RetryClip[]): boolean {
  return couldBeMissed(clip) && others.some((o) => isRetryOf(clip, o));
}
