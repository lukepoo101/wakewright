import { describe, expect, test } from "bun:test";
import { noiseUnits, speechLikeLevels } from "@wakewright/fake-kiosk/aac";
import { encodeWav, synthesize } from "@wakewright/fake-kiosk/synth";
import { insertClip } from "../src/db/clips.ts";
import { endPause, startPause } from "../src/db/collection.ts";
import { decodeAdts } from "../src/kiosk/aac-decode.ts";
import { RtspRing, toAdts } from "../src/kiosk/rtsp-ring.ts";
import {
  MAX_PENDING,
  Prewake,
  PREWAKE_LEASE_MS,
  PREWAKE_TTL_MS,
  type SliceOffsets,
} from "../src/prewake.ts";
import { readWav } from "../src/wav.ts";
import { quietLog, testParts } from "./helpers.ts";

// The parent's half of the pre-wake slicer, end to end in memory: a ring
// of real AAC-LC (noise substitution, fake-kiosk/aac.ts), a fired clip cut
// from the same audio, alignment, masks, leases and the stored slices.

const CONFIG = Uint8Array.of(0x14, 0x08);
const T0 = Date.parse("2026-12-10T12:00:00.000Z");
const FRAMES = 640; // 40.96 s
/** The fired wake word's end on the parent's clock. */
const FIRED = T0 + 35_000;
/** The device's clock runs 700 ms ahead of the parent's. */
const SKEW = 700;
const iso = (ms: number) => new Date(ms).toISOString();

async function setup(options: { units?: Uint8Array[] } = {}) {
  let now = FIRED + 3000;
  const parts = await testParts({ now: () => now });
  const { db } = parts;
  db.run(
    `INSERT INTO devices (id, name, source, config_json, rtsp_enabled, rtsp_port, rtsp_username,
       created_at, updated_at)
     VALUES ('d1', 'Kitchen', 'kiosk_satellite', '{"baseUrl":"http://kitchen.test:2324"}', 1,
       8554, 'kiosk', 't', 't')`,
  );
  const units = options.units ?? noiseUnits(speechLikeLevels(FRAMES, 11));
  const ring = new RtspRing(30);
  units.forEach((u, i) => {
    ring.push(u, (5000 + i * 1024) >>> 0, T0 + i * 64);
  });
  // What the decoder makes of the whole run: decoded sample n is played at
  // T0 + 128 ms + n / 16 on the parent's clock.
  const decoded = decodeAdts(toAdts(units, CONFIG)).pcm;
  const at = (ms: number) => Math.round((ms - T0 - 128) * 16);
  let access: {
    ring: RtspRing;
    config: Uint8Array;
    preRollSeconds: number;
    connected: boolean;
  } | null = {
    ring,
    config: CONFIG,
    preRollSeconds: 30,
    connected: true,
  };
  const stored: number[] = [];
  const prewake = new Prewake({
    db,
    blobs: parts.blobs,
    contexts: parts.contexts,
    rings: { access: () => access },
    log: quietLog,
    now: () => now,
    settle: false,
    onStored: () => stored.push(now),
  });

  let n = 0;
  async function clip(
    reason: "fired" | "near_miss",
    endMs: number,
    audio: Int16Array = decoded.slice(at(endMs) - 48_000, at(endMs)),
  ) {
    const wav = encodeWav(audio);
    const blob = await parts.blobs.put(wav);
    const id = `clip-${++n}`;
    insertClip(
      db,
      {
        id,
        device_id: "d1",
        source_ref: String(endMs + SKEW),
        audio_sha256: blob.sha256,
        captured_at: iso(endMs + SKEW),
        ingested_at: iso(now),
        capture_reason: reason,
        wake_word: "Alexa",
        engine: "vsWakeWord",
        score: 0.9,
        threshold: 0.5,
        peak_db: -6,
        rms_db: -30,
        clipped_samples: 0,
        clipped_longest_run: 0,
        duration_ms: 3000,
        sensitivity_json: '{"engine":"vsWakeWord","sensitivity":"Sensitive"}',
        source_meta_json: "{}",
        collection_session_id: null,
        parent_clip_id: null,
        audio_origin: "device_pcm",
        derivation_json: null,
      },
      { size: blob.size, mediaType: "audio/wav" },
    );
    return parts.db
      .query<import("../src/db/clips.ts").ClipRow, [string]>("SELECT * FROM clips WHERE id = ?")
      .get(id) as import("../src/db/clips.ts").ClipRow;
  }

  return {
    ...parts,
    prewake,
    ring,
    decoded,
    at,
    clip,
    stored,
    advance(ms: number) {
      now += ms;
    },
    removeRing() {
      access = null;
    },
    children: () =>
      db
        .query<import("../src/db/clips.ts").ClipRow, []>(
          "SELECT * FROM clips WHERE capture_reason = 'pre_wake_miss' ORDER BY captured_at",
        )
        .all(),
  };
}

function slice(startMs: number, endMs: number, extra: Partial<SliceOffsets> = {}): SliceOffsets {
  return {
    startMs,
    endMs,
    wordEndMs: endMs - 250,
    match: "exact",
    heard: "alexa",
    gainDb: 4.5,
    vadThreshold: 0.5,
    ...extra,
  };
}

describe("the pre-wake slicer, parent side", () => {
  test("aligns the fired clip, masks earlier clips and leases the audio", async () => {
    const t = await setup();
    await t.clip("fired", FIRED - 20_000); // an earlier wake word
    await t.clip("near_miss", FIRED - 9_000);
    const fired = await t.clip("fired", FIRED);
    expect(await t.prewake.process(fired)).toBe("queued");
    expect(t.prewake.size).toBe(1);

    const [job, more] = t.prewake.take("w1", 8);
    expect(more).toBeUndefined();
    if (!job) throw new Error("no job");
    // The trigger is the fired clip's end, found to the sample despite the skew.
    const trigger = t.at(FIRED);
    const first = trigger % 16;
    expect(job.triggerMs).toBe((trigger - first) / 16);
    expect(job.durationMs).toBe(job.triggerMs - 1500);
    expect(job.wakeWord).toBe("Alexa");
    expect(job.fuzzy).toBe(false);
    expect(Date.parse(job.leaseExpiresAt)).toBe(FIRED + 3000 + PREWAKE_LEASE_MS);
    // Up to 1 s after the earlier fire, and 3 s before to 1 s after the near miss.
    expect(job.masks).toEqual([
      { startMs: 0, endMs: job.triggerMs - 20_000 + 1000 },
      { startMs: job.triggerMs - 9_000 - 3000, endMs: job.triggerMs - 9_000 + 1000 },
    ]);

    // Only the lessee gets the audio: 16 kHz mono PCM16 from the run.
    expect(t.prewake.audio("w2", job.id)).toBeNull();
    const wav = t.prewake.audio("w1", job.id) as Uint8Array;
    const info = readWav(wav);
    expect(info).toMatchObject({ sampleRate: 16_000, channels: 1, bitsPerSample: 16 });
    expect(info.dataBytes).toBe(job.durationMs * 32);
    const pcm = new Int16Array(wav.slice(44).buffer);
    expect(pcm).toEqual(t.decoded.slice(first, first + job.durationMs * 16));
    // Another worker cannot take it while it is leased.
    expect(t.prewake.take("w2", 8)).toEqual([]);
  });

  test("stores each slice as a pre-wake miss of the fired clip, then forgets the audio", async () => {
    const t = await setup();
    const fired = await t.clip("fired", FIRED);
    await t.prewake.process(fired);
    const [job] = t.prewake.take("w1", 1);
    if (!job) throw new Error("no job");
    const a = job.triggerMs - 9_000;
    const result = await t.prewake.submit("w1", job.id, {
      slicerVersion: "parakeet+1+silero@97001b5+slicer+1",
      slices: [slice(a - 2850, a + 250, { wordEndMs: a }), slice(a + 400, a + 2000)],
    });
    expect(result).toEqual({ ok: true, stored: 2, skipped: 0 });
    expect(t.prewake.size).toBe(0);
    expect(t.stored).toHaveLength(1);

    const [child, second] = t.children();
    if (!child || !second) throw new Error("no children");
    expect(child).toMatchObject({
      device_id: "d1",
      capture_reason: "pre_wake_miss",
      parent_clip_id: fired.id,
      audio_origin: "rtsp_aac_32k",
      source_ref: `prewake:${fired.source_ref}:-9000`,
      captured_at: iso(FIRED + SKEW - 9_000),
      wake_word: "Alexa",
      engine: "vsWakeWord",
      score: null,
      threshold: 0.5,
      duration_ms: 3100,
      sensitivity_json: fired.sensitivity_json,
      collection_session_id: null,
    });
    expect(JSON.parse(child.derivation_json ?? "{}")).toMatchObject({
      slicerVersion: "parakeet+1+silero@97001b5+slicer+1",
      match: "exact",
      heard: "alexa",
      offsetMs: -11_850,
      wordEndMs: -9_000,
      alignmentFullSearch: false,
    });
    expect(JSON.parse(child.derivation_json ?? "{}").alignmentCorr).toBeGreaterThan(0.99);
    // The slice is the run's own audio at those offsets.
    const bytes = new Uint8Array(await t.blobs.file(child.audio_sha256).arrayBuffer());
    const first = t.at(FIRED) % 16;
    const from = first + (a - 2850) * 16;
    expect(new Int16Array(bytes.slice(44).buffer)).toEqual(t.decoded.slice(from, from + 3100 * 16));
    expect(child.peak_db).toBeLessThan(0);
    expect(child.rms_db).toBeLessThan(child.peak_db as number);

    // The job is gone: a second post, or the audio, is refused.
    expect(t.prewake.audio("w1", job.id)).toBeNull();
    expect(await t.prewake.submit("w1", job.id, { slicerVersion: "x", slices: [] })).toEqual({
      ok: false,
      reason: "stale",
    });
    // The same miss found again (the same fired clip once more) is not stored twice.
    await t.prewake.process(fired);
    const [again] = t.prewake.take("w1", 1);
    if (!again) throw new Error("no job");
    expect(
      await t.prewake.submit("w1", again.id, {
        slicerVersion: "x",
        slices: [slice(a - 2850, a + 250, { wordEndMs: a })],
      }),
    ).toEqual({ ok: true, stored: 0, skipped: 1 });
    expect(t.children()).toHaveLength(2);
  });

  test("skips slices that do not fit the job or fall in a pause", async () => {
    const t = await setup();
    await t.clip("near_miss", FIRED - 9_000);
    const fired = await t.clip("fired", FIRED);
    await t.prewake.process(fired);
    const [job] = t.prewake.take("w1", 1);
    if (!job) throw new Error("no job");
    const m = job.triggerMs - 9_000;
    // A pause that ended long ago covers the moment 20 s before the trigger.
    startPause(t.db, { id: "p1", at: iso(FIRED + SKEW - 21_000), userId: null });
    endPause(t.db, iso(FIRED + SKEW - 19_000));
    const result = await t.prewake.submit("w1", job.id, {
      slicerVersion: "x",
      slices: [
        slice(m - 2000, m), // overlaps the near miss's mask
        slice(job.durationMs - 1000, job.durationMs + 500), // past the end of the audio
        slice(1000, 1900), // too short
        slice(4000, 7200), // too long
        slice(9000, 11_000, { match: "fuzzy" }), // fuzzy is off
        slice(job.triggerMs - 20_000 - 1000, job.triggerMs - 20_000 + 1000), // in the pause
        slice(2000, 4000),
        slice(3500, 5500), // overlaps the one before
      ],
    });
    expect(result).toEqual({ ok: true, stored: 1, skipped: 7 });
    expect(t.children().map((c) => c.duration_ms)).toEqual([2000]);
  });

  test("never guesses from the clocks: no match, no job", async () => {
    const t = await setup();
    const other = synthesize({ kind: "bursts", seed: 3, syllables: 4 });
    const fired = await t.clip("fired", FIRED, other);
    expect(await t.prewake.process(fired)).toBe("alignment_failed");
    expect(t.prewake.size).toBe(0);
    // A fired clip from before the ring's audio began cannot be found either.
    const early = await t.clip("fired", T0 + 1000, other);
    expect(await t.prewake.process(early)).toBe("alignment_failed");
    // Nor can one whose run is gone (the ring was turned off).
    const third = await t.clip("fired", FIRED - 2000);
    t.removeRing();
    expect(await t.prewake.process(third)).toBe("no_ring");
  });

  test("a lease expires and the job goes to the next worker", async () => {
    const t = await setup();
    await t.prewake.process(await t.clip("fired", FIRED));
    const [job] = t.prewake.take("w1", 1);
    if (!job) throw new Error("no job");
    t.advance(PREWAKE_LEASE_MS);
    expect(t.prewake.audio("w1", job.id)).toBeNull();
    expect(await t.prewake.submit("w1", job.id, { slicerVersion: "x", slices: [] })).toEqual({
      ok: false,
      reason: "stale",
    });
    expect(t.prewake.take("w2", 1).map((j) => j.id)).toEqual([job.id]);
    expect(t.prewake.audio("w2", job.id)).not.toBeNull();
  });

  test("audio is dropped and zeroed on TTL, pause, ring stop, cap and shutdown", async () => {
    const t = await setup();
    const fired = await t.clip("fired", FIRED);
    await t.prewake.process(fired);
    t.advance(PREWAKE_TTL_MS);
    expect(t.prewake.take("w1", 8)).toEqual([]);
    expect(t.prewake.size).toBe(0);

    await t.prewake.process(fired);
    startPause(t.db, { id: "p2", at: iso(FIRED + PREWAKE_TTL_MS + 4000), userId: null });
    expect(t.prewake.take("w1", 8)).toEqual([]);
    expect(t.prewake.size).toBe(0);
    expect(await t.prewake.process(fired)).toBe("paused");
    endPause(t.db, iso(FIRED + PREWAKE_TTL_MS + 5000));

    await t.prewake.process(fired);
    t.prewake.dropDevice("other");
    expect(t.prewake.size).toBe(1);
    t.prewake.dropDevice("d1");
    expect(t.prewake.size).toBe(0);

    for (let i = 0; i < MAX_PENDING + 3; i++) await t.prewake.process(fired);
    expect(t.prewake.size).toBe(MAX_PENDING);
    t.prewake.stop();
    expect(t.prewake.size).toBe(0);
    expect(await t.prewake.process(fired)).toBe("paused");
  });

  test("a job's PCM is zeroed when it is dropped", async () => {
    const t = await setup();
    await t.prewake.process(await t.clip("fired", FIRED));
    const internal = (t.prewake as unknown as { pending: Map<string, { pcm: Int16Array }> })
      .pending;
    const [held] = [...internal.values()];
    const pcm = held?.pcm as Int16Array;
    expect(pcm.some((v) => v !== 0)).toBe(true);
    t.prewake.dropAll("test");
    expect(pcm.every((v) => v === 0)).toBe(true);
  });
});
