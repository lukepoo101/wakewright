// Finds where a fired clip sits in the decoded pre-wake audio (ADR 0022):
// normalised cross-correlation (NCC) of the clip's own 3 s of PCM16 against
// one contiguous run of the ring, computed with an FFT.
//
// - NCC at lag k is the dot product of the zero-mean clip with the run's
//   samples k .. k + n, over the clip's norm and the run window's own
//   zero-mean energy, so it is 1 for a perfect match at any level.
// - The search first covers ±3 s around the lag the clocks predict, then
//   once the whole run when that fails.
// - The gate the spike measured (40/40 true matches, 0/1,573 false ones):
//   peak NCC ≥ 0.80, and the peak at least 1.5 times the best NCC more than
//   50 ms away from it (a guard against repeated audio).
// - Wall clocks are never used instead: no match means no slices.

export const MIN_CORRELATION = 0.8;
export const MIN_PEAK_RATIO = 1.5;
const SAMPLE_RATE = 16_000;
const SEARCH_SAMPLES = 3 * SAMPLE_RATE;
const EXCLUSION_SAMPLES = SAMPLE_RATE / 20; // 50 ms

export type AlignmentFailure = "too_short" | "silent" | "low_correlation" | "ambiguous";

export interface Alignment {
  ok: boolean;
  /** Why not, when not ok. */
  reason: AlignmentFailure | null;
  /** The run sample where the clip starts (at the best peak, even when not ok). */
  offset: number;
  correlation: number;
  peakRatio: number;
  /** Whether the full-run search was needed. */
  fullSearch: boolean;
}

export interface AlignOptions {
  /** The run sample the clocks say the clip starts at. */
  predictedOffset?: number | null;
  minCorrelation?: number;
  minPeakRatio?: number;
}

/** Aligns `clip` within `run`: ±3 s around the prediction, then the whole run. */
export function alignClip(
  clip: Int16Array,
  run: Int16Array,
  options: AlignOptions = {},
): Alignment {
  const gate = {
    corr: options.minCorrelation ?? MIN_CORRELATION,
    ratio: options.minPeakRatio ?? MIN_PEAK_RATIO,
  };
  const lags = run.length - clip.length + 1;
  if (clip.length === 0 || lags < 1) return failed("too_short");
  if (energy(clip) === 0) return failed("silent");
  const predicted = options.predictedOffset;
  if (predicted !== undefined && predicted !== null && Number.isFinite(predicted)) {
    const from = Math.max(0, Math.round(predicted) - SEARCH_SAMPLES);
    const to = Math.min(lags, Math.round(predicted) + SEARCH_SAMPLES + 1);
    if (to - from > 0 && (from > 0 || to < lags)) {
      const near = search(clip, run, from, to, gate, false);
      if (near.ok) return near;
    }
  }
  return search(clip, run, 0, lags, gate, true);
}

function failed(reason: AlignmentFailure): Alignment {
  return { ok: false, reason, offset: 0, correlation: 0, peakRatio: 0, fullSearch: false };
}

// NCC for lags [from, to) and the gate.
function search(
  clip: Int16Array,
  run: Int16Array,
  from: number,
  to: number,
  gate: { corr: number; ratio: number },
  fullSearch: boolean,
): Alignment {
  const ncc = normalisedCorrelation(clip, run.subarray(from, to - 1 + clip.length));
  let best = 0;
  for (let k = 1; k < ncc.length; k++) if ((ncc[k] ?? 0) > (ncc[best] ?? 0)) best = k;
  const peak = ncc[best] ?? 0;
  let second = Number.NEGATIVE_INFINITY;
  for (let k = 0; k < ncc.length; k++) {
    if (Math.abs(k - best) > EXCLUSION_SAMPLES) second = Math.max(second, ncc[k] ?? 0);
  }
  const peakRatio = second > 0 ? peak / second : peak > 0 ? Number.POSITIVE_INFINITY : 0;
  const reason: AlignmentFailure | null =
    peak < gate.corr ? "low_correlation" : peakRatio < gate.ratio ? "ambiguous" : null;
  return {
    ok: reason === null,
    reason,
    offset: from + best,
    correlation: peak,
    peakRatio,
    fullSearch,
  };
}

function energy(x: Int16Array): number {
  let e = 0;
  for (const v of x) e += v * v;
  return e;
}

/**
 * NCC of `template` at every lag of `signal` (signal.length - template.length + 1
 * values). Windows with no energy score 0.
 */
export function normalisedCorrelation(template: Int16Array, signal: Int16Array): Float64Array {
  const n = template.length;
  const lags = signal.length - n + 1;
  if (lags < 1 || n === 0) return new Float64Array(0);
  let mean = 0;
  for (const v of template) mean += v;
  mean /= n;
  let tNorm = 0;
  for (const v of template) tNorm += (v - mean) ** 2;
  tNorm = Math.sqrt(tNorm);
  const out = new Float64Array(lags);
  if (tNorm === 0) return out;

  const size = nextPow2(signal.length + n);
  // One complex FFT carries both real inputs: the signal in the real part,
  // the zero-mean template in the imaginary part.
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  for (let i = 0; i < signal.length; i++) re[i] = signal[i] ?? 0;
  for (let i = 0; i < n; i++) im[i] = (template[i] ?? 0) - mean;
  fft(re, im, false);
  // X = (Z[k] + conj Z[-k]) / 2, T = (Z[k] - conj Z[-k]) / 2i; correlation
  // spectrum X · conj(T).
  const pr = new Float64Array(size);
  const pi = new Float64Array(size);
  for (let k = 0; k < size; k++) {
    const j = (size - k) % size;
    const zr = re[k] ?? 0;
    const zi = im[k] ?? 0;
    const cr = re[j] ?? 0;
    const ci = -(im[j] ?? 0);
    const xr = (zr + cr) / 2;
    const xi = (zi + ci) / 2;
    // (Z - conj Z[-k]) / 2i = ((zi - ci) - i (zr - cr)) / 2
    const tr = (zi - ci) / 2;
    const ti = -(zr - cr) / 2;
    pr[k] = xr * tr + xi * ti;
    pi[k] = xi * tr - xr * ti;
  }
  re.fill(0);
  im.fill(0);
  fft(pr, pi, true);

  // The window energies, zero-mean, from prefix sums.
  let sum = 0;
  let sq = 0;
  for (let i = 0; i < n; i++) {
    const v = signal[i] ?? 0;
    sum += v;
    sq += v * v;
  }
  for (let k = 0; k < lags; k++) {
    if (k > 0) {
      const gone = signal[k - 1] ?? 0;
      const added = signal[k + n - 1] ?? 0;
      sum += added - gone;
      sq += added * added - gone * gone;
    }
    const windowEnergy = sq - (sum * sum) / n;
    out[k] = windowEnergy > 1e-6 ? (pr[k] ?? 0) / size / (tNorm * Math.sqrt(windowEnergy)) : 0;
  }
  pr.fill(0);
  pi.fill(0);
  return out;
}

function nextPow2(n: number): number {
  let p = 1;
  while (p < n) p *= 2;
  return p;
}

// In-place iterative radix-2 FFT; `inverse` without the 1/N scale.
function fft(re: Float64Array, im: Float64Array, inverse: boolean): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i] as number;
      re[i] = re[j] as number;
      re[j] = tr;
      const ti = im[i] as number;
      im[i] = im[j] as number;
      im[j] = ti;
    }
  }
  const sign = inverse ? 1 : -1;
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const angle = (sign * 2 * Math.PI) / len;
    const wr = Math.cos(angle);
    const wi = Math.sin(angle);
    for (let start = 0; start < n; start += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < half; k++) {
        const a = start + k;
        const b = a + half;
        const br = re[b] as number;
        const bi = im[b] as number;
        const xr = br * cr - bi * ci;
        const xi = br * ci + bi * cr;
        re[b] = (re[a] as number) - xr;
        im[b] = (im[a] as number) - xi;
        re[a] = (re[a] as number) + xr;
        im[a] = (im[a] as number) + xi;
        const nr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = nr;
      }
    }
  }
}
