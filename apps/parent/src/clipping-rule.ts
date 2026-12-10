// Clipping: samples at 16-bit full scale (32767 or -32768).
//
// A single full-scale sample is a peak that touched the top of the range
// for 62.5 µs; it adds no audible distortion and does not change what a
// model hears. Distortion comes from the waveform being flattened against
// the limit, which takes consecutive full-scale samples. So a clip is
// flagged as clipped when it has a run of at least CLIPPED_RUN consecutive
// full-scale samples: the default start threshold of Audacity's Find
// Clipping (https://manual.audacityteam.org/man/find_clipping.html). The
// device's count of full-scale samples is always shown on the clip page.
//
// Two weaker signals sit beside the flag, for finding clips whose input
// gain runs hot without being flattened: a clip touched full scale when
// any sample reached it, even one at a time, and it is near full scale
// when its peak is within NEAR_FULL_SCALE_DB of the limit.

/** Consecutive full-scale samples that make a clip count as clipped. */
export const CLIPPED_RUN = 3;

/** A peak at or above this level (dBFS) is near full scale. */
export const NEAR_FULL_SCALE_DB = -1;

export function isClipped(longestRun: number | null): boolean {
  return longestRun !== null && longestRun >= CLIPPED_RUN;
}

/** At least one sample reached full scale, in a run or not. */
export function touchedFullScale(clippedSamples: number | null): boolean {
  return clippedSamples !== null && clippedSamples > 0;
}

/** The peak came within NEAR_FULL_SCALE_DB of full scale; null is silence. */
export function nearFullScale(peakDb: number | null): boolean {
  return peakDb !== null && peakDb >= NEAR_FULL_SCALE_DB;
}
