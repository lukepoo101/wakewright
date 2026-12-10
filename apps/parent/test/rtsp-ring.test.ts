import { describe, expect, test } from "bun:test";
import { RING_EXTRA_SECONDS, RtspRing, toAdts } from "../src/kiosk/rtsp-ring.ts";

const FRAME_MS = 64;
const T0 = 1_765_000_000_000;

function unit(n: number, size = 250): Uint8Array {
  const out = new Uint8Array(size).fill((n % 250) + 1);
  new DataView(out.buffer).setUint32(0, n);
  return out;
}
const idOf = (u: Uint8Array) => new DataView(u.buffer, u.byteOffset).getUint32(0);

/** Pushes `count` contiguous units starting at RTP `rtp0`, received in real time from `at`. */
function feed(ring: RtspRing, from: number, count: number, rtp0: number, at: number, size = 250) {
  for (let i = 0; i < count; i++) {
    ring.push(unit(from + i, size), (rtp0 + i * 1024) >>> 0, at + i * FRAME_MS);
  }
}

describe("the pre-wake ring", () => {
  test("holds pre-roll + 20 s in a fixed amount of RAM", () => {
    const ring = new RtspRing(30);
    expect(ring.seconds).toBe(30 + RING_EXTRA_SECONDS);
    expect(ring.byteCapacity).toBe(50 * 6000);
    feed(ring, 0, 2000, 0, T0); // 128 s of audio
    expect(ring.frames).toBeLessThanOrEqual(ring.capacityFrames);
    expect(ring.bufferedSeconds()).toBeCloseTo(50, 0);
  });

  test("a snapshot is the requested window of one contiguous run", () => {
    const ring = new RtspRing(30);
    feed(ring, 0, 600, 1000, T0); // 38.4 s
    const around = T0 + 30_000;
    const snap = ring.snapshotContiguous(around, 10_000, 2000);
    if (!snap) throw new Error("no snapshot");
    expect(snap.complete).toBe(true);
    expect(snap.startWallMs).toBeLessThanOrEqual(around - 10_000);
    expect(snap.endWallMs).toBeGreaterThanOrEqual(around + 2000);
    const ids = snap.units.map(idOf);
    expect(ids).toEqual(ids.map((_, i) => (ids[0] ?? 0) + i)); // in order, no gaps
    expect(snap.units).toHaveLength(Math.ceil(12_000 / FRAME_MS) + 1);
    expect(snap.firstRtpTimestamp).toBe(1000 + (ids[0] ?? 0) * 1024);
    // Copies, not views into the ring.
    ring.clear();
    expect(idOf(snap.units[0] as Uint8Array)).toBe(ids[0] as number);
  });

  test("splits runs at RTP gaps and never returns audio across one", () => {
    const ring = new RtspRing(30);
    feed(ring, 0, 100, 0, T0); // run 1: 6.4 s
    // The microphone paused for 3 s: the clock jumped and nothing arrived.
    feed(ring, 100, 100, 100 * 1024 + 48_000, T0 + 6400 + 3000);
    expect(ring.runCount).toBe(2);
    expect(ring.bufferedSeconds()).toBeCloseTo(6.4, 1);

    const before = ring.snapshotContiguous(T0 + 5000, 20_000, 0);
    expect(before?.units.map(idOf).at(-1)).toBeLessThan(100);
    expect(before?.complete).toBe(false); // the run starts after the window does
    const after = ring.snapshotContiguous(T0 + 12_000, 20_000, 0);
    expect(after?.units.map(idOf)[0]).toBe(100);
    // Nothing was received in the gap itself.
    expect(ring.snapshotContiguous(T0 + 8000, 1000)).toBeNull();
  });

  test("a dropped unit, a step backwards and a break all start a new run", () => {
    const ring = new RtspRing(10);
    feed(ring, 0, 10, 0, T0);
    ring.push(unit(10), 11 * 1024, T0 + 11 * FRAME_MS); // one unit missing
    expect(ring.runCount).toBe(2);
    ring.push(unit(11), 5 * 1024, T0 + 12 * FRAME_MS); // backwards
    expect(ring.runCount).toBe(3);
    ring.push(unit(12), 6 * 1024, T0 + 13 * FRAME_MS); // contiguous with the last
    expect(ring.runCount).toBe(3);
    ring.breakRun();
    ring.push(unit(13), 7 * 1024, T0 + 14 * FRAME_MS);
    expect(ring.runCount).toBe(4);
    // A few samples of capture jitter is not a gap.
    ring.push(unit(14), 8 * 1024 + 40, T0 + 15 * FRAME_MS);
    expect(ring.runCount).toBe(4);
  });

  test("capture jitter between units does not hide the moment from a snapshot", () => {
    const ring = new RtspRing(10);
    // Each step is 1,024 + 256 samples (+16 ms): within tolerance, so one
    // run, but with a 16 ms hole between consecutive units.
    for (let i = 0; i < 50; i++) ring.push(unit(i), i * 1280, T0 + i * 80);
    expect(ring.runCount).toBe(1);
    const inHole = T0 + 10 * 80 + 70; // after unit 10 ends, before unit 11 starts
    const snap = ring.snapshotContiguous(inHole, 500, 500);
    expect(snap?.units.map(idOf)).toContain(10);
    expect(snap?.units.map(idOf)).toContain(11);
  });

  test("the 32-bit RTP timestamp wrap is not a gap", () => {
    const ring = new RtspRing(10);
    feed(ring, 0, 200, 0xffffffff - 100 * 1024, T0);
    expect(ring.runCount).toBe(1);
    expect(ring.bufferedSeconds()).toBeCloseTo((200 * 1024) / 16000, 3);
    const snap = ring.snapshotContiguous(T0 + 100 * FRAME_MS, 2000, 2000);
    expect(snap?.complete).toBe(true);
    expect(snap?.units.map(idOf)).toEqual(
      Array.from({ length: snap?.units.length ?? 0 }, (_, i) => 100 - 32 + i),
    );
  });

  test("bursty arrival does not move the timeline: the earliest arrival anchors it", () => {
    const ring = new RtspRing(10);
    // Ten units arrive together 500 ms late, then the rest on time.
    for (let i = 0; i < 10; i++) ring.push(unit(i), i * 1024, T0 + 500 + 10 * FRAME_MS);
    for (let i = 10; i < 50; i++) ring.push(unit(i), i * 1024, T0 + i * FRAME_MS);
    const snap = ring.snapshotContiguous(T0 + 1000, 1000);
    expect(snap?.startWallMs).toBe(T0);
    expect(snap?.units.map(idOf)[0]).toBe(0);
  });

  test("maps the run to the device's clock from a sender report", () => {
    const ring = new RtspRing(10);
    feed(ring, 0, 50, 5000, T0);
    // The device says RTP 5000 + 49 × 1024 is its wall-clock 1,000,000 ms.
    ring.noteSenderReport(5000 + 49 * 1024, 1_000_000);
    const snap = ring.snapshotContiguous(T0 + 49 * FRAME_MS, 49 * FRAME_MS);
    expect(snap?.deviceStartWallMs).toBe(1_000_000 - 49 * FRAME_MS);
  });

  test("evicts by bytes as well as time, with the arena wrapping cleanly", () => {
    const ring = new RtspRing(10);
    const sizes = [250, 900, 37, 1500, 4000, 12, 611];
    let rtp = 0;
    for (let n = 0; n < 3000; n++) {
      ring.push(unit(n, sizes[n % sizes.length]), rtp, T0 + n * FRAME_MS);
      rtp = (rtp + 1024) >>> 0;
      if (n % 97 === 0) {
        const snap = ring.snapshotContiguous(T0 + n * FRAME_MS, 60_000);
        const ids = snap?.units.map(idOf) ?? [];
        // Every unit comes back intact and in order, ending with the newest.
        expect(ids.at(-1)).toBe(n);
        expect(ids).toEqual(ids.map((_, i) => n - ids.length + 1 + i));
        snap?.units.forEach((u, i) => {
          expect(u.length).toBe(sizes[(ids[i] ?? 0) % sizes.length] as number);
          expect(u[u.length - 1]).toBe(((ids[i] ?? 0) % 250) + 1);
        });
      }
    }
    expect(ring.frames).toBeLessThan(ring.capacityFrames);
  });

  test("clear() zeroes every byte and forgets everything", () => {
    const ring = new RtspRing(10);
    feed(ring, 0, 300, 0, T0);
    expect(ring.isZeroed()).toBe(false);
    ring.clear();
    expect(ring.isZeroed()).toBe(true);
    expect(ring.frames).toBe(0);
    expect(ring.runCount).toBe(0);
    expect(ring.bufferedSeconds()).toBe(0);
    expect(ring.snapshotContiguous(T0 + 1000, 1000)).toBeNull();
  });
});

describe("ADTS", () => {
  test("frames each unit with a header from the SDP config", () => {
    const config = Uint8Array.fromHex("1408");
    const adts = toAdts([new Uint8Array(100).fill(1), new Uint8Array(3).fill(2)], config);
    expect(adts.length).toBe(107 + 10);
    // AAC-LC, 16 kHz (index 8), mono, no CRC, frame length 107.
    expect([...adts.subarray(0, 7)]).toEqual([0xff, 0xf1, 0x60, 0x40, 0x0d, 0x7f, 0xfc]);
    expect(adts[7]).toBe(1);
    expect([...adts.subarray(107, 110)]).toEqual([0xff, 0xf1, 0x60]);
    expect((((adts[110] ?? 0) & 3) << 11) | ((adts[111] ?? 0) << 3) | ((adts[112] ?? 0) >> 5)).toBe(
      10,
    );
  });

  test("refuses what ADTS cannot carry", () => {
    expect(() => toAdts([new Uint8Array(9000)], Uint8Array.fromHex("1408"))).toThrow(/too large/);
    expect(() => toAdts([], Uint8Array.fromHex("2b08"))).toThrow();
  });
});
