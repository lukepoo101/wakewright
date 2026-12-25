import { describe, expect, test } from "bun:test";
import { noiseUnits, speechLikeLevels } from "@wakewright/fake-kiosk/aac";
import { encodeWav } from "@wakewright/fake-kiosk/synth";
import type { DeclaredWorker } from "../src/config.ts";
import { type ClipRow, getClipRow, insertClip } from "../src/db/clips.ts";
import { startPause } from "../src/db/collection.ts";
import { decodeAdts } from "../src/kiosk/aac-decode.ts";
import { RtspRing, toAdts } from "../src/kiosk/rtsp-ring.ts";
import { testApi } from "./helpers.ts";

// Worker protocol 4 over HTTP: the `prewake_slicer` capability, slice jobs
// only when there is nothing to judge, the job's audio for its lessee only,
// and the results becoming pre-wake miss clips the judges then get.

const CONFIG = Uint8Array.of(0x14, 0x08);
// Recent, because the summary counts the last 24 hours of the real clock.
const T0 = Date.now() - 60_000;
const FIRED = T0 + 35_000;
const TOKEN = "declared-token-of-slicer-0123456789";
const OTHER = "declared-token-of-other-0123456789";
const STT = {
  id: "stt",
  version: "tiny+1",
  name: "Speech",
  kind: "speech_to_text",
  wakeWords: null,
};
const OWW = {
  id: "openwakeword",
  version: "x+1",
  name: "oWW",
  kind: "wake_word_model",
  wakeWords: ["alexa"],
};

function declared(name: string, token: string, judges: string[] | null = null): DeclaredWorker {
  return { name, token, notes: "", enabled: true, judges };
}

async function setup() {
  const now = FIRED + 3000;
  const units = noiseUnits(speechLikeLevels(640, 5));
  const ring = new RtspRing(30);
  units.forEach((u, i) => {
    ring.push(u, i * 1024, T0 + i * 64);
  });
  const decoded = decodeAdts(toAdts(units, CONFIG)).pcm;
  const t = await testApi({
    now: () => now,
    declared: [declared("slicer", TOKEN), declared("other", OTHER, ["openwakeword"])],
    rings: {
      access: (id) =>
        id === "d1" ? { ring, config: CONFIG, preRollSeconds: 30, connected: true } : null,
    },
  });
  await t.setUp();
  t.db.run(
    `INSERT INTO devices (id, name, source, config_json, rtsp_enabled, rtsp_port, rtsp_username,
       created_at, updated_at)
     VALUES ('d1', 'Kitchen', 'kiosk_satellite', '{"baseUrl":"http://kitchen.test:2324"}', 1,
       8554, 'kiosk', 't', 't')`,
  );
  const end = Math.round((FIRED - T0 - 128) * 16);
  const wav = encodeWav(decoded.slice(end - 48_000, end));
  const blob = await t.blobs.put(wav);
  insertClip(
    t.db,
    {
      id: "fired-1",
      device_id: "d1",
      source_ref: String(FIRED),
      audio_sha256: blob.sha256,
      captured_at: new Date(FIRED).toISOString(),
      ingested_at: new Date(now).toISOString(),
      capture_reason: "fired",
      wake_word: "alexa",
      engine: "vsWakeWord",
      score: 0.9,
      threshold: 0.6,
      peak_db: -6,
      rms_db: -30,
      clipped_samples: 0,
      clipped_longest_run: 0,
      duration_ms: 3000,
      sensitivity_json: null,
      source_meta_json: "{}",
      collection_session_id: null,
      parent_clip_id: null,
      audio_origin: "device_pcm",
      derivation_json: null,
    },
    { size: blob.size, mediaType: "audio/wav" },
  );
  expect(await t.prewake.process(getClipRow(t.db, "fired-1") as ClipRow)).toBe("queued");

  function worker(token: string, path: string, json?: unknown) {
    const headers = new Headers({ Authorization: `Bearer ${token}` });
    if (json !== undefined) headers.set("Content-Type", "application/json");
    return t.api.request(`http://localhost/api/worker/v1${path}`, {
      method: json === undefined ? "GET" : "POST",
      headers,
      body: json === undefined ? undefined : JSON.stringify(json),
    });
  }

  async function claim(
    token: string,
    extra: { protocol?: number; capabilities?: string[]; types?: object[] } = {},
  ) {
    const res = await worker(token, "/jobs/claim", {
      protocol: extra.protocol ?? 4,
      worker: { name: "host", version: "0.6.0" },
      types: extra.types ?? [STT],
      capabilities: extra.capabilities ?? ["prewake_slicer"],
      max: 8,
      waitSeconds: 0,
    });
    expect(res.status).toBe(200);
    return (await res.json()) as {
      jobs: { id: string; clipId: string }[];
      slices: { id: string; triggerMs: number; durationMs: number; masks: unknown[] }[];
    };
  }

  return { ...t, worker, claim };
}

describe("worker protocol 4: pre-wake slice jobs", () => {
  test("come only after clips to judge, and only to a slicer that may run stt", async () => {
    const t = await setup();
    // The fired clip itself waits for judging: that comes first.
    const first = await t.claim(TOKEN);
    expect(first.jobs.map((j) => j.clipId)).toEqual(["fired-1"]);
    expect(first.slices).toEqual([]);
    // Not without the capability, nor over protocol 3, nor without stt.
    expect(await t.claim(TOKEN, { capabilities: [] })).toEqual({ jobs: [], slices: [] });
    expect(await t.claim(TOKEN, { protocol: 3 })).toEqual({ jobs: [], slices: [] });
    expect((await t.claim(OTHER, { types: [OWW, STT] })).slices).toEqual([]);
    // Nothing left to judge: the slice job.
    const second = await t.claim(TOKEN);
    expect(second.jobs).toEqual([]);
    expect(second.slices).toHaveLength(1);
    expect(second.slices[0]?.durationMs).toBe((second.slices[0]?.triggerMs ?? 0) - 1500);
    // Leased: nobody gets it again.
    expect((await t.claim(TOKEN)).slices).toEqual([]);
  });

  test("audio for the lessee only; results become judged pre-wake miss clips", async () => {
    const t = await setup();
    await t.claim(TOKEN); // the fired clip's judging job
    const [job] = (await t.claim(TOKEN)).slices;
    if (!job) throw new Error("no slice job");
    expect((await t.worker(OTHER, `/prewake/${job.id}/audio`)).status).toBe(404);
    const audio = await t.worker(TOKEN, `/prewake/${job.id}/audio`);
    expect(audio.status).toBe(200);
    expect(audio.headers.get("Content-Type")).toBe("audio/wav");
    expect(audio.headers.get("Cache-Control")).toBe("private, no-store");
    expect((await audio.arrayBuffer()).byteLength).toBe(44 + job.durationMs * 32);

    const end = job.triggerMs - 6000;
    const body = {
      slicerVersion: "parakeet-tdt-0.6b-v2@0bbb45a+1+silero@97001b5+slicer+1",
      slices: [
        {
          startMs: end - 3100,
          endMs: end,
          wordEndMs: end - 250,
          match: "exact",
          heard: "alexa",
          gainDb: 3,
          vadThreshold: 0.5,
        },
      ],
    };
    // A slice too long is refused outright.
    const tooLong = { ...body, slices: [{ ...body.slices[0], startMs: end - 3200 }] };
    expect((await t.worker(TOKEN, `/prewake/${job.id}/results`, tooLong)).status).toBe(400);
    expect((await t.worker(OTHER, `/prewake/${job.id}/results`, body)).status).toBe(409);
    expect((await t.worker(TOKEN, `/prewake/${job.id}/results`, body)).status).toBe(204);
    expect((await t.worker(TOKEN, `/prewake/${job.id}/results`, body)).status).toBe(409);
    expect((await t.worker(TOKEN, `/prewake/${job.id}/audio`)).status).toBe(404);

    const list = await (await t.request("/api/v1/clips?kind=pre_wake_miss")).json();
    expect(list.clips).toHaveLength(1);
    const [clip] = list.clips;
    expect(clip).toMatchObject({
      kind: "pre_wake_miss",
      parentClipId: "fired-1",
      audioOrigin: "rtsp_aac_32k",
      score: null,
      threshold: 0.6,
      durationMs: 3100,
      derivation: { match: "exact", heard: "alexa", offsetMs: -9100, wordEndMs: -6250 },
    });
    expect(clip.derivation.alignmentCorr).toBeGreaterThan(0.99);
    const fired = await (await t.request("/api/v1/clips/fired-1")).json();
    expect(fired.clip).toMatchObject({
      kind: "fired",
      parentClipId: null,
      audioOrigin: "device_pcm",
    });
    const summary = await (await t.request("/api/v1/clips/summary")).json();
    expect(summary.last24h).toMatchObject({ fired: 1, preWakeMiss: 1 });

    // The new clip is judged like any other; a yes makes it a missed wake word.
    const next = await t.claim(TOKEN);
    expect(next.jobs.map((j) => j.clipId)).toEqual([clip.id]);
    const verdict = {
      instance: "stt",
      type: "stt",
      version: "tiny+1",
      verdict: "yes",
      score: null,
      threshold: null,
      transcript: "Alexa",
      detail: null,
      durationMs: 10,
    };
    const posted = await t.worker(TOKEN, `/jobs/${next.jobs[0]?.id}/results`, {
      results: [verdict],
    });
    expect(posted.status).toBe(204);
    const missed = await (await t.request("/api/v1/clips?mismatch=missed_wake")).json();
    expect(missed.clips.map((c: { id: string }) => c.id)).toEqual([clip.id]);
  });

  test("pausing collection drops the job", async () => {
    const t = await setup();
    await t.claim(TOKEN);
    startPause(t.db, { id: "p", at: new Date(FIRED + 2000).toISOString(), userId: null });
    expect((await t.claim(TOKEN)).slices).toEqual([]);
    expect(t.prewake.size).toBe(0);
  });
});
