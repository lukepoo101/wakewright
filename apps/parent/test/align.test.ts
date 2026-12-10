import { describe, expect, test } from "bun:test";
import { noiseUnits, speechLikeLevels } from "@wakewright/fake-kiosk/aac";
import { synthesize } from "@wakewright/fake-kiosk/synth";
import { decodeAdts } from "../src/kiosk/aac-decode.ts";
import { alignClip, MIN_CORRELATION, normalisedCorrelation } from "../src/kiosk/align.ts";
import { toAdts } from "../src/kiosk/rtsp-ring.ts";

const CONFIG = Uint8Array.of(0x14, 0x08);
const CLIP = 48_000; // 3 s

/** 50 s of decoded "room" audio: noise with a speech-like envelope. */
function room(seed: number, frames = 782): Int16Array {
  return decodeAdts(toAdts(noiseUnits(speechLikeLevels(frames, seed)), CONFIG)).pcm;
}

/** A copy with independent noise added at `snrDb`, like a second encoding. */
function noisy(x: Int16Array, snrDb: number, seed = 9): Int16Array {
  let power = 0;
  for (const v of x) power += v * v;
  const sigma = Math.sqrt(power / x.length / 10 ** (snrDb / 10));
  let s = seed;
  const out = new Int16Array(x.length);
  for (let i = 0; i < x.length; i++) {
    s = (Math.imul(s, 1_103_515_245) + 12_345) >>> 0;
    const u = s / 2 ** 32 - 0.5;
    out[i] = Math.max(-32768, Math.min(32767, Math.round((x[i] ?? 0) + u * sigma * 3.46)));
  }
  return out;
}

describe("aligning the fired clip", () => {
  const run = room(3);

  test("NCC matches a direct computation", () => {
    const t = run.slice(1000, 1400);
    const signal = run.subarray(900, 1600);
    const fast = normalisedCorrelation(t, signal);
    const direct = (k: number) => {
      const n = t.length;
      const mt = t.reduce((a, v) => a + v, 0) / n;
      const w = signal.subarray(k, k + n);
      const mw = w.reduce((a, v) => a + v, 0) / n;
      let num = 0;
      let et = 0;
      let ew = 0;
      for (let i = 0; i < n; i++) {
        num += ((t[i] ?? 0) - mt) * ((w[i] ?? 0) - mw);
        et += ((t[i] ?? 0) - mt) ** 2;
        ew += ((w[i] ?? 0) - mw) ** 2;
      }
      return num / Math.sqrt(et * ew);
    };
    for (const k of [0, 37, 100, 299]) expect(fast[k] ?? 0).toBeCloseTo(direct(k), 6);
    expect(fast[100] ?? 0).toBeCloseTo(1, 9);
  });

  test("finds a true match to the sample, near the prediction or anywhere", () => {
    const offset = 600_123;
    const clip = noisy(run.slice(offset, offset + CLIP), 12);
    const near = alignClip(clip, run, { predictedOffset: offset + 25_000 });
    expect(near).toMatchObject({ ok: true, reason: null, offset, fullSearch: false });
    expect(near.correlation).toBeGreaterThanOrEqual(MIN_CORRELATION);
    expect(near.peakRatio).toBeGreaterThanOrEqual(1.5);
    // The clocks were 30 s off: the ±3 s search fails, the whole run does not.
    const far = alignClip(clip, run, { predictedOffset: offset - 30 * 16_000 });
    expect(far).toMatchObject({ ok: true, offset, fullSearch: true });
    expect(alignClip(clip, run, {})).toMatchObject({ ok: true, offset, fullSearch: true });
  });

  test("never accepts audio that is not in the run", () => {
    const other = room(99, 60).slice(10_000, 10_000 + CLIP);
    const shifted = room(3, 900).slice(800_000, 800_000 + CLIP); // past the run's end
    const tone = synthesize({ kind: "bursts", seed: 4, syllables: 5 });
    for (const clip of [tone, shifted]) {
      const result = alignClip(clip, run, { predictedOffset: 400_000 });
      expect(result.ok).toBe(false);
      expect(result.reason).toBe("low_correlation");
      expect(result.correlation).toBeLessThan(MIN_CORRELATION);
    }
    expect(alignClip(other, run).ok).toBe(false);
  });

  test("refuses an ambiguous match in repeated audio", () => {
    const piece = run.slice(100_000, 100_000 + 4 * 16_000);
    const repeated = new Int16Array(piece.length * 2);
    repeated.set(piece, 0);
    repeated.set(piece, piece.length);
    const result = alignClip(piece.slice(8000, 8000 + CLIP), repeated);
    expect(result).toMatchObject({ ok: false, reason: "ambiguous" });
    expect(result.correlation).toBeCloseTo(1, 6);
    expect(result.peakRatio).toBeLessThan(1.5);
  });

  test("a silent or longer-than-the-run clip fails cleanly", () => {
    expect(alignClip(new Int16Array(CLIP), run)).toMatchObject({ ok: false, reason: "silent" });
    expect(alignClip(run.slice(0, CLIP), run.slice(0, 1000))).toMatchObject({
      ok: false,
      reason: "too_short",
    });
    // A run of digital silence: every window scores 0.
    expect(alignClip(run.slice(0, CLIP), new Int16Array(CLIP * 4)).reason).toBe("low_correlation");
  });
});
