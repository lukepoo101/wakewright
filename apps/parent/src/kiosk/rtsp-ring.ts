import { AAC_FRAME_SAMPLES, AUDIO_SAMPLE_RATE, parseAudioSpecificConfig } from "./rtsp-wire.ts";

// The pre-wake ring: the last (pre-roll + 20) seconds of one device's AAC
// audio, in RAM only. It is never written to the database, the blob store
// or a log; clear() zeroes it, and the RTSP manager clears it whenever the
// stream stops (pause, device removed or turned off, shutdown).
//
// Audio arrives as AAC access units of 1,024 samples (64 ms at 16 kHz),
// each with its RTP timestamp. Consecutive units advance the timestamp by
// 1,024; anything else (the tablet's microphone paused, the encoder dropped
// frames, a reconnect, the 32-bit timestamp wrapping is *not* one) starts a
// new contiguous run. A snapshot never crosses a run boundary, so the audio
// it returns has no hidden gaps: a later decoder can map its samples to
// time exactly.

const FRAME_MS = (AAC_FRAME_SAMPLES * 1000) / AUDIO_SAMPLE_RATE;
/** Extra seconds kept beyond the pre-roll: the clip itself and slack. */
export const RING_EXTRA_SECONDS = 20;
/**
 * RTP timestamps come from the tablet's capture clock, so consecutive units
 * may be a few samples off 1,024. A dropped unit is a jump of 1,024 or more.
 */
const GAP_TOLERANCE_SAMPLES = 256;
/** Bytes per second reserved: Kiosk Satellite sends about 4,000 (32 kbit/s). */
const BYTES_PER_SECOND = 6000;

interface Run {
  /** Estimated parent wall clock (ms) of the run's first sample. */
  anchorMs: number;
  /** The device's own clock from its RTCP sender report: (sample offset, ms). */
  device: { offset: number; wallMs: number } | null;
}

export interface RingSnapshot {
  /** The run it was cut from; ids are never reused within a ring. */
  runId: number;
  /** Raw AAC access units, copies, oldest first, with no gaps between them. */
  units: Uint8Array[];
  /** The RTP timestamp of the first unit. */
  firstRtpTimestamp: number;
  /** Parent wall clock (ms) of the first sample and just after the last. */
  startWallMs: number;
  endWallMs: number;
  /** The device's clock (ms) of the first sample, from its sender reports, when known. */
  deviceStartWallMs: number | null;
  /** True when the run covers the whole requested window. */
  complete: boolean;
}

export class RtspRing {
  readonly seconds: number;
  readonly capacityFrames: number;
  private readonly bytes: Uint8Array;
  private readonly offsetOf: Uint32Array;
  private readonly lengthOf: Uint16Array;
  private readonly rtpOf: Uint32Array;
  /** Samples since its run's first unit. */
  private readonly sampleOf: Float64Array;
  private readonly receivedOf: Float64Array;
  private readonly runOf: Uint32Array;
  private readonly runs = new Map<number, Run>();
  private head = 0;
  private count = 0;
  private writeAt = 0;
  private runId = 0;
  private broken = true;

  constructor(preRollSeconds: number) {
    this.seconds = preRollSeconds + RING_EXTRA_SECONDS;
    this.capacityFrames = Math.ceil((this.seconds * AUDIO_SAMPLE_RATE) / AAC_FRAME_SAMPLES) + 1;
    this.bytes = new Uint8Array(this.seconds * BYTES_PER_SECOND);
    this.offsetOf = new Uint32Array(this.capacityFrames);
    this.lengthOf = new Uint16Array(this.capacityFrames);
    this.rtpOf = new Uint32Array(this.capacityFrames);
    this.sampleOf = new Float64Array(this.capacityFrames);
    this.receivedOf = new Float64Array(this.capacityFrames);
    this.runOf = new Uint32Array(this.capacityFrames);
  }

  /** RAM held, in bytes. */
  get byteCapacity(): number {
    return this.bytes.length;
  }

  get frames(): number {
    return this.count;
  }

  /** How many contiguous runs the buffered audio is split into. */
  get runCount(): number {
    return this.runs.size;
  }

  /** Adds one access unit received at `receivedMs` (parent wall clock). */
  push(unit: Uint8Array, rtpTimestamp: number, receivedMs: number): void {
    if (unit.length === 0 || unit.length > this.bytes.length / 8) return;
    const last = this.count > 0 ? this.index(this.count - 1) : -1;
    let sample = 0;
    if (last >= 0 && !this.broken) {
      const step = (rtpTimestamp - (this.rtpOf[last] ?? 0)) >>> 0;
      if (Math.abs(step - AAC_FRAME_SAMPLES) <= GAP_TOLERANCE_SAMPLES) {
        sample = (this.sampleOf[last] ?? 0) + step;
      } else {
        this.broken = true;
      }
    }
    if (last < 0 || this.broken) {
      this.runId = (this.runId + 1) >>> 0;
      this.runs.set(this.runId, { anchorMs: receivedMs, device: null });
      this.broken = false;
      sample = 0;
    }
    // A unit cannot arrive before it was captured, so the earliest arrival
    // (less its position) is the best estimate of when the run started.
    const run = this.runs.get(this.runId) as Run;
    run.anchorMs = Math.min(run.anchorMs, receivedMs - (sample * 1000) / AUDIO_SAMPLE_RATE);

    let at = this.writeAt;
    if (at + unit.length > this.bytes.length) {
      // Wrap: the tail beyond `at` holds the oldest units; they go first.
      while (this.count > 0 && (this.offsetOf[this.head] ?? 0) >= at) this.evict();
      this.bytes.fill(0, at);
      at = 0;
    }
    while (this.count > 0 && this.overlaps(this.head, at, unit.length)) this.evict();
    if (this.count === this.capacityFrames) this.evict();

    this.bytes.set(unit, at);
    const i = this.index(this.count);
    this.offsetOf[i] = at;
    this.lengthOf[i] = unit.length;
    this.rtpOf[i] = rtpTimestamp >>> 0;
    this.sampleOf[i] = sample;
    this.receivedOf[i] = receivedMs;
    this.runOf[i] = this.runId;
    this.count++;
    this.writeAt = at + unit.length;

    const newest = this.wallOf(i);
    while (this.count > 1 && newest - this.wallOf(this.head) > this.seconds * 1000) this.evict();
  }

  /** The next unit starts a new run (a reconnect, or a new RTP source). */
  breakRun(): void {
    this.broken = true;
  }

  /**
   * Records the device's clock from an RTCP sender report, which maps an
   * RTP timestamp of the current run to the tablet's wall clock (the clock
   * its clips' timestamps use).
   */
  noteSenderReport(rtpTimestamp: number, deviceWallMs: number): void {
    if (this.count === 0 || this.broken) return;
    const last = this.index(this.count - 1);
    const run = this.runs.get(this.runOf[last] ?? 0);
    if (!run) return;
    const delta = (rtpTimestamp - (this.rtpOf[last] ?? 0)) | 0;
    run.device = { offset: (this.sampleOf[last] ?? 0) + delta, wallMs: deviceWallMs };
  }

  /** Parent wall clock (ms) of the newest unit's first sample, or null when empty. */
  newestWallMs(): number | null {
    return this.count === 0 ? null : this.wallOf(this.index(this.count - 1));
  }

  /** Seconds of contiguous audio ending with the newest unit. */
  bufferedSeconds(): number {
    if (this.count === 0) return 0;
    const last = this.index(this.count - 1);
    const runId = this.runOf[last];
    let first = last;
    for (let n = this.count - 1; n >= 0; n--) {
      const i = this.index(n);
      if (this.runOf[i] !== runId) break;
      first = i;
    }
    const samples = (this.sampleOf[last] ?? 0) - (this.sampleOf[first] ?? 0) + AAC_FRAME_SAMPLES;
    return samples / AUDIO_SAMPLE_RATE;
  }

  /**
   * The gap-free run of audio around `aroundWallMs` (parent wall clock):
   * the units of the run that contains that moment which overlap the
   * closed window [aroundWallMs − preRollMs, aroundWallMs + postRollMs].
   * Null when no buffered run contains the moment.
   */
  snapshotContiguous(aroundWallMs: number, preRollMs: number, postRollMs = 0): RingSnapshot | null {
    const target = this.runAt(aroundWallMs);
    if (target === null) return null;
    const from = aroundWallMs - preRollMs;
    const to = aroundWallMs + postRollMs;
    const picked: number[] = [];
    let runStart = Number.POSITIVE_INFINITY;
    let runEnd = Number.NEGATIVE_INFINITY;
    for (let n = 0; n < this.count; n++) {
      const i = this.index(n);
      if (this.runOf[i] !== target) continue;
      const start = this.wallOf(i);
      runStart = Math.min(runStart, start);
      runEnd = Math.max(runEnd, start + FRAME_MS);
      if (start + FRAME_MS > from && start <= to) picked.push(i);
    }
    const first = picked[0];
    const last = picked.at(-1);
    if (first === undefined || last === undefined) return null;
    const run = this.runs.get(target);
    const firstSample = this.sampleOf[first] ?? 0;
    return {
      runId: target,
      units: picked.map((i) => {
        const at = this.offsetOf[i] ?? 0;
        return this.bytes.slice(at, at + (this.lengthOf[i] ?? 0));
      }),
      firstRtpTimestamp: this.rtpOf[first] ?? 0,
      startWallMs: this.wallOf(first),
      endWallMs: this.wallOf(last) + FRAME_MS,
      deviceStartWallMs: run?.device
        ? run.device.wallMs + ((firstSample - run.device.offset) * 1000) / AUDIO_SAMPLE_RATE
        : null,
      complete: runStart <= from && runEnd >= to,
    };
  }

  /** The id of the unbroken run that holds the moment (parent wall clock), or null. */
  runAt(atWallMs: number): number | null {
    // The run whose span [first unit's start, last unit's end) contains the
    // moment. Units within a run may sit a few samples apart (capture
    // jitter), so the span is matched rather than single units.
    const spans = new Map<number, { start: number; end: number }>();
    for (let n = 0; n < this.count; n++) {
      const i = this.index(n);
      const runId = this.runOf[i] ?? 0;
      const start = this.wallOf(i);
      const span = spans.get(runId);
      if (span) span.end = Math.max(span.end, start + FRAME_MS);
      else spans.set(runId, { start, end: start + FRAME_MS });
    }
    let target: number | null = null;
    for (const [runId, span] of spans) {
      if (span.start <= atWallMs && atWallMs < span.end) target = runId;
    }
    return target;
  }

  /** The id of the run the newest unit belongs to, or null when empty. */
  newestRun(): number | null {
    return this.count === 0 ? null : (this.runOf[this.index(this.count - 1)] ?? null);
  }

  /** Zeroes every byte and forgets every unit and run. */
  clear(): void {
    this.bytes.fill(0);
    this.offsetOf.fill(0);
    this.lengthOf.fill(0);
    this.rtpOf.fill(0);
    this.sampleOf.fill(0);
    this.receivedOf.fill(0);
    this.runOf.fill(0);
    this.runs.clear();
    this.head = this.count = this.writeAt = 0;
    this.broken = true;
  }

  /** For tests: whether every byte of the audio store is zero. */
  isZeroed(): boolean {
    return this.bytes.every((b) => b === 0);
  }

  private index(n: number): number {
    return (this.head + n) % this.capacityFrames;
  }

  private wallOf(i: number): number {
    const run = this.runs.get(this.runOf[i] ?? 0);
    return (run?.anchorMs ?? 0) + ((this.sampleOf[i] ?? 0) * 1000) / AUDIO_SAMPLE_RATE;
  }

  private overlaps(i: number, at: number, length: number): boolean {
    const start = this.offsetOf[i] ?? 0;
    return start < at + length && start + (this.lengthOf[i] ?? 0) > at;
  }

  private evict(): void {
    const i = this.head;
    const runId = this.runOf[i] ?? 0;
    const at = this.offsetOf[i] ?? 0;
    this.bytes.fill(0, at, at + (this.lengthOf[i] ?? 0));
    this.head = (this.head + 1) % this.capacityFrames;
    this.count--;
    const next = this.count > 0 ? this.runOf[this.head] : undefined;
    if (next !== runId && runId !== this.runId) this.runs.delete(runId);
    if (this.count === 0) this.writeAt = 0;
  }
}

/**
 * Wraps raw AAC-LC access units in 7-byte ADTS headers built from the
 * stream's AudioSpecificConfig (the SDP's `config=`), the form an AAC
 * decoder reads as a file or stream.
 */
export function toAdts(units: readonly Uint8Array[], config: Uint8Array): Uint8Array {
  const asc = parseAudioSpecificConfig(config);
  if (asc.objectType < 1 || asc.objectType > 4 || asc.sampleRateIndex > 12 || asc.channels > 7) {
    throw new Error("ADTS can carry only AAC Main, LC, SSR or LTP with up to 7 channels.");
  }
  const total = units.reduce((n, u) => n + 7 + u.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const unit of units) {
    const length = 7 + unit.length;
    if (length > 0x1fff) throw new Error("An access unit is too large for ADTS.");
    out[at] = 0xff;
    out[at + 1] = 0xf1; // MPEG-4, layer 0, no CRC
    out[at + 2] =
      ((asc.objectType - 1) << 6) | (asc.sampleRateIndex << 2) | ((asc.channels >> 2) & 1);
    out[at + 3] = ((asc.channels & 3) << 6) | ((length >> 11) & 3);
    out[at + 4] = (length >> 3) & 0xff;
    out[at + 5] = ((length & 7) << 5) | 0x1f; // buffer fullness 0x7ff: variable bit rate
    out[at + 6] = 0xfc; // one raw data block
    out.set(unit, at + 7);
    at += length;
  }
  return out;
}
