import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createFakeKiosk } from "@wakewright/fake-kiosk";
import { noiseUnits, speechLikeLevels } from "@wakewright/fake-kiosk/aac";
import { createFakeRtsp } from "@wakewright/fake-kiosk/rtsp";
import { encodeWav, synthesize } from "@wakewright/fake-kiosk/synth";
import { makeCertificate } from "@wakewright/fake-kiosk/tls";
import { type ClipRow, getClipRow, insertClip } from "../src/db/clips.ts";
import { endPause, startPause } from "../src/db/collection.ts";
import { getContext, insertContextBlob } from "../src/db/contexts.ts";
import { decodeAdts } from "../src/kiosk/aac-decode.ts";
import { RtspRing, toAdts } from "../src/kiosk/rtsp-ring.ts";
import { testApi } from "./helpers.ts";

// Context recordings (ADR 0023) end to end in memory: a ring of real AAC-LC
// (noise, fake-kiosk/aac.ts), clips cut from the same audio, the match, the
// stored recording or the reason there is none, the API and the clean-up.

const CONFIG = Uint8Array.of(0x14, 0x08);
const T0 = Date.parse("2026-12-10T12:00:00.000Z");
const FRAMES = 640; // 40.96 s
/** A clip's end on the parent's clock, with plenty of audio either side. */
const END = T0 + 35_000;
/** The device's clock runs 700 ms ahead of the parent's. */
const SKEW = 700;
const TOKEN = "declared-token-of-worker-0123456789";
const iso = (ms: number) => new Date(ms).toISOString();

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});

async function setup(
  options: {
    context?: 0 | 1;
    frames?: number;
    /** No unit from here to there. */ gap?: number;
    /** How far the device's clock runs ahead of the parent's, in ms. */ skew?: number;
  } = {},
) {
  let now = END + 3000;
  const skew = options.skew ?? SKEW;
  const units = noiseUnits(speechLikeLevels(FRAMES, 11));
  const ring = new RtspRing(30);
  units.slice(0, options.frames ?? FRAMES).forEach((u, i) => {
    if (i !== options.gap) ring.push(u, i * 1024, T0 + i * 64);
  });
  const decoded = decodeAdts(toAdts(units, CONFIG)).pcm;
  const at = (ms: number) => Math.round((ms - T0 - 128) * 16);
  const access = { ring, config: CONFIG, preRollSeconds: 30, connected: true };
  let held: typeof access | null = access;
  const t = await testApi({
    now: () => now,
    rings: { access: () => held },
    declared: [{ name: "w", token: TOKEN, notes: "", enabled: true, judges: null }],
  });
  await t.setUp();
  t.db.run(
    `INSERT INTO devices (id, name, source, config_json, rtsp_enabled, rtsp_port, rtsp_username,
       rtsp_context, created_at, updated_at)
     VALUES ('d1', 'Test device', 'kiosk_satellite', '{"baseUrl":"http://device.test:2324"}', 1,
       8554, 'kiosk', ?, 't', 't')`,
    [options.context ?? 1],
  );
  let n = 0;
  async function clip(
    kind: "fired" | "near_miss",
    endMs = END,
    audio: Int16Array = decoded.slice(at(endMs) - 48_000, at(endMs)),
  ): Promise<ClipRow> {
    return storeClip(t, `clip-${++n}`, kind, endMs + skew, encodeWav(audio), now);
  }
  return {
    ...t,
    ring,
    access,
    units,
    decoded,
    at,
    clip,
    context: (c: ClipRow) => getContext(t.db, c.id),
    removeRing() {
      held = null;
    },
    advance(ms: number) {
      now += ms;
    },
    blobs: t.blobs,
    contextBlobs: () =>
      t.db
        .query<{ sha256: string }, []>(
          "SELECT sha256 FROM blobs WHERE privacy_class = 'audio_context'",
        )
        .all()
        .map((r) => r.sha256),
  };
}

async function storeClip(
  t: Awaited<ReturnType<typeof testApi>>,
  id: string,
  kind: "fired" | "near_miss",
  capturedMs: number,
  wav: Uint8Array,
  now: number,
  deviceId = "d1",
): Promise<ClipRow> {
  const blob = await t.blobs.put(wav);
  insertClip(
    t.db,
    {
      id,
      device_id: deviceId,
      source_ref: id,
      audio_sha256: blob.sha256,
      captured_at: iso(capturedMs),
      ingested_at: iso(now),
      capture_reason: kind,
      wake_word: "alexa",
      engine: "vsWakeWord",
      score: 0.9,
      threshold: 0.5,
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
  return getClipRow(t.db, id) as ClipRow;
}

async function pcm(bytes: ArrayBuffer): Promise<Int16Array> {
  return new Int16Array(bytes.slice(44));
}

describe("context recordings", () => {
  test("a fired clip gets 2 s before, itself and 1 s after, and does not change", async () => {
    const t = await setup();
    const clip = await t.clip("fired");
    const original = await t.blobs.file(clip.audio_sha256).bytes();
    expect(await t.prewake.process(clip)).toBe("queued");
    const c = t.context(clip);
    expect(c).toMatchObject({
      reason: null,
      audio_origin: "rtsp_aac_32k",
      clip_start_sample: 32_000,
      clip_end_sample: 80_000,
      total_samples: 96_000,
    });
    expect(c?.match_correlation).toBeGreaterThan(0.99);
    // Sample for sample the stream's own audio, despite the skewed clock.
    const audio = await pcm(await t.blobs.file(c?.audio_sha256 ?? "").arrayBuffer());
    const end = t.at(END);
    expect(audio).toEqual(t.decoded.slice(end - 80_000, end + 16_000));
    expect(getClipRow(t.db, clip.id)).toEqual(clip);
    expect(await t.blobs.file(clip.audio_sha256).bytes()).toEqual(original);
  });

  test("a near miss gets one too, and is never searched for missed wake words", async () => {
    const t = await setup();
    const clip = await t.clip("near_miss");
    expect(await t.prewake.process(clip)).toBe("context_only");
    expect(t.context(clip)).toMatchObject({ reason: null, total_samples: 96_000 });
    expect(t.prewake.size).toBe(0);
  });

  test("off by default: nothing is stored, and near misses are not looked for", async () => {
    const t = await setup({ context: 0 });
    const near = await t.clip("near_miss");
    const fired = await t.clip("fired");
    const look = spyOn(t.ring, "snapshotContiguous");
    expect(await t.prewake.process(near)).toBe("not_wanted");
    expect(look).not.toHaveBeenCalled();
    expect(await t.prewake.process(fired)).toBe("queued");
    expect(t.context(near)).toBeNull();
    expect(t.context(fired)).toBeNull();
    expect(t.contextBlobs()).toEqual([]);
  });

  test("keeps what follows when that is less than a second, with its real length", async () => {
    // The stream ends 400 ms after the clip does.
    const t = await setup({ frames: 550 }); // 35.2 s
    const clip = await t.clip("fired", T0 + 34_800);
    await t.prewake.process(clip);
    const c = t.context(clip);
    expect(c?.reason).toBeNull();
    expect((c?.total_samples ?? 0) - (c?.clip_end_sample ?? 0)).toBe(400 * 16);
  });

  test("is saved even when there is nothing to search for missed wake words", async () => {
    const t = await setup();
    await t.clip("fired", END - 1000); // masks everything before the next one
    const clip = await t.clip("fired");
    expect(await t.prewake.process(clip)).toBe("nothing_to_search");
    expect(t.context(clip)?.reason).toBeNull();
  });

  describe("saves nothing and records why", () => {
    async function reason(
      t: Awaited<ReturnType<typeof setup>>,
      clip: ClipRow,
    ): Promise<string | null | undefined> {
      await t.prewake.process(clip);
      expect(t.contextBlobs()).toEqual([]);
      expect(t.context(clip)?.audio_sha256).toBeNull();
      return t.context(clip)?.reason;
    }

    test("the clip does not match the stream", async () => {
      const t = await setup();
      const other = synthesize({ kind: "bursts", seed: 3, syllables: 4 });
      const clip = await t.clip("near_miss", END, other);
      expect(await reason(t, clip)).toBe("match_failed");
      expect(t.context(clip)?.match_correlation).toBeLessThan(0.8);
    });

    test("a gap inside the clip, or in the 2 s before it", async () => {
      const inside = await setup({ gap: Math.round((END - T0 - 1000) / 64) });
      expect(await reason(inside, await inside.clip("fired"))).toBe("gap");
      const gap = Math.round((END - T0 - 4000) / 64);
      const before = await setup({ gap });
      // The generated noise depends on where decoding starts, so cut the
      // clip from the stretch after the gap.
      const after = decodeAdts(toAdts(before.units.slice(gap + 1), CONFIG)).pcm;
      const end = before.at(END) - (gap + 1) * 1024;
      const clip = await before.clip("fired", END, after.slice(end - 48_000, end));
      expect(await reason(before, clip)).toBe("gap");
      // The clip itself was found: only its lead-in is broken.
      expect(before.context(clip)?.match_correlation).toBeGreaterThan(0.9);
    });

    test("the stream is down, and no ring holds the moment", async () => {
      const t = await setup({ frames: 300 }); // the audio stops 16 s before the clip
      t.access.connected = false;
      expect(await reason(t, await t.clip("near_miss"))).toBe("stream_down");
      const off = await setup();
      const clip = await off.clip("fired");
      off.removeRing();
      expect(await reason(off, clip)).toBe("stream_down");
    });

    test("a near miss collected long after the ring moved on is not even decoded", async () => {
      const t = await setup();
      const look = spyOn(t.ring, "snapshotContiguous");
      const audio = synthesize({ kind: "bursts", seed: 4, syllables: 3 });
      expect(await reason(t, await t.clip("near_miss", T0 - 600_000, audio))).toBe("too_old");
      expect(look).not.toHaveBeenCalled();
    });

    test("the audio cannot be decoded, or the clip cannot be read", async () => {
      const t = await setup();
      t.access.config = Uint8Array.of(0x12, 0x10); // 44.1 kHz stereo
      expect(await reason(t, await t.clip("fired"))).toBe("decode_failed");
      const gone = await setup();
      const clip = await gone.clip("fired");
      gone.blobs.remove(clip.audio_sha256);
      expect(await reason(gone, clip)).toBe("clip_unreadable");
    });

    test("collection is paused, or was at any time in the recording", async () => {
      const t = await setup();
      const clip = await t.clip("fired");
      // A short pause wholly inside the second after the clip.
      startPause(t.db, { id: "p1", at: iso(END + 300), userId: null });
      endPause(t.db, iso(END + 600));
      expect(await reason(t, clip)).toBe("paused");
      const open = await setup();
      const other = await open.clip("near_miss");
      startPause(open.db, { id: "p2", at: iso(END + 2500), userId: null });
      expect(await reason(open, other)).toBe("paused");
    });

    test("a pause that starts while the file is written, and a disk that fails", async () => {
      const t = await setup();
      const clip = await t.clip("fired");
      const put = t.blobs.put.bind(t.blobs);
      const spy = spyOn(t.blobs, "put").mockImplementation(async (bytes) => {
        const done = await put(bytes);
        startPause(t.db, { id: "p1", at: iso(END + 4000), userId: null });
        return done;
      });
      expect(await reason(t, clip)).toBe("paused");
      spy.mockRestore();

      const full = await setup();
      const next = await full.clip("fired");
      spyOn(full.blobs, "put").mockRejectedValue(new Error("no space"));
      // The search for missed wake words goes on regardless.
      expect(await full.prewake.process(next)).toBe("queued");
      expect(full.context(next)?.reason).toBe("error");
      expect(full.contextBlobs()).toEqual([]);
    });
  });

  // Pauses are stored on the parent's clock; clips carry the device's.
  test.each([-2000, 0, 3000])(
    "a pause counts by the parent's clock, with the device's %i ms off",
    async (skew) => {
      for (const [from, to, saved] of [
        [-5400, -5100, true], // just before the 2 s before the clip
        [-4900, -4800, false],
        [300, 600, false],
        [900, 1200, false], // across the end
        [1100, 1400, true], // just after the second after it
      ] as const) {
        const t = await setup({ skew });
        const clip = await t.clip("fired");
        startPause(t.db, { id: "p1", at: iso(END + from), userId: null });
        endPause(t.db, iso(END + to));
        await t.prewake.process(clip);
        expect([from, t.context(clip)?.reason]).toEqual([from, saved ? null : "paused"]);
        expect(t.contextBlobs()).toHaveLength(saved ? 1 : 0);
      }
    },
  );

  // The device's clock is 4 s ahead, so neither run holds the second clip's
  // time and it has to be looked for in the newest one.
  test.each([1, 0] as const)(
    "two wakes either side of a short reconnect are both found (context recordings %i)",
    async (context) => {
      const t = await setup({ context, skew: 4000, frames: 320 }); // 20.48 s
      const second = t.units.slice(320, 405); // 5.44 s, after half a second of nothing
      t.ring.breakRun();
      second.forEach((u, i) => {
        t.ring.push(u, (400 + i) * 1024, T0 + 20_980 + i * 64);
      });
      const pcm2 = decodeAdts(toAdts(second, CONFIG)).pcm;
      const end = (5400 - 128) * 16;
      const clips = [
        await t.clip("fired", T0 + 15_000),
        await t.clip("fired", T0 + 20_980 + 5400, pcm2.slice(end - 48_000, end)),
      ];
      t.prewake.handleClips(clips);
      for (let i = 0; i < 200 && t.prewake.size < 2; i++) await Bun.sleep(5);
      expect(t.prewake.size).toBe(2);
      expect(clips.map((c) => t.context(c)?.reason)).toEqual(
        context ? [null, null] : [undefined, undefined],
      );
    },
  );

  test("a ring replaced while a burst is looked at is not mistaken for the old one", async () => {
    const t = await setup();
    const units = noiseUnits(speechLikeLevels(FRAMES, 12));
    const other = new RtspRing(30);
    units.forEach((u, i) => {
      other.push(u, i * 1024, T0 + i * 64);
    });
    const audio = decodeAdts(toAdts(units, CONFIG)).pcm.slice(t.at(END) - 48_000, t.at(END));
    const clips = [await t.clip("near_miss", END - 9000), await t.clip("near_miss", END, audio)];
    const save = t.contexts.save.bind(t.contexts);
    spyOn(t.contexts, "save").mockImplementation(async (...args) => {
      await save(...args);
      t.access.ring = other;
    });
    t.prewake.handleClips(clips);
    for (let i = 0; i < 200 && clips.some((c) => !t.context(c)); i++) await Bun.sleep(5);
    expect(clips.map((c) => t.context(c)?.reason)).toEqual([null, null]);
  });

  test("off: each wake word reads the ring once, for the pre-roll and slack only, as before", async () => {
    const t = await setup({ context: 0 });
    const look = spyOn(t.ring, "snapshotContiguous");
    t.prewake.handleClips([
      await t.clip("fired", END - 9000),
      await t.clip("near_miss", END - 4000),
      await t.clip("fired", END),
    ]);
    for (let i = 0; i < 200 && t.prewake.size < 2; i++) await Bun.sleep(5);
    expect(t.prewake.size).toBe(2);
    // The clip's middle on the device's clock; 30 s + 3 s + 6 s before, 3 s + 6 s after.
    const middle = END + SKEW - 1500;
    // Each clip's file is read on its own, so either may come first.
    expect(look.mock.calls.toSorted((a, b) => a[0] - b[0])).toEqual([
      [middle - 9000, 39_000, 9000],
      [middle, 39_000, 9000],
    ]);
  });

  test("turning it off, or deleting the clip, while the file is written leaves nothing", async () => {
    for (const change of [
      "UPDATE devices SET rtsp_context = 0",
      "DELETE FROM clips WHERE id = 'clip-1'",
    ]) {
      const t = await setup();
      const clip = await t.clip("near_miss");
      const put = t.blobs.put.bind(t.blobs);
      let sha256 = "";
      spyOn(t.blobs, "put").mockImplementation(async (bytes) => {
        const done = await put(bytes);
        sha256 = done.sha256;
        t.db.run(change);
        return done;
      });
      await t.prewake.process(clip);
      expect(sha256).not.toBe("");
      expect(t.context(clip)).toBeNull();
      expect(t.contextBlobs()).toEqual([]);
      expect(await t.blobs.file(sha256).exists()).toBe(false);
    }
  });

  test("a burst decodes the ring once, and each clip gets its own recording", async () => {
    const t = await setup();
    const clips = [
      await t.clip("near_miss", END - 9000),
      await t.clip("near_miss", END - 1500),
      await t.clip("fired", END),
    ];
    const look = spyOn(t.ring, "snapshotContiguous");
    t.prewake.handleClips(clips);
    for (let i = 0; i < 400 && clips.some((c) => !t.context(c)); i++) await Bun.sleep(5);
    expect(clips.map((c) => t.context(c)?.reason)).toEqual([null, null, null]);
    expect(new Set(clips.map((c) => t.context(c)?.audio_sha256)).size).toBe(3);
    expect(look).toHaveBeenCalledTimes(1);
    // Handed over again, there is nothing left to do for the near misses.
    t.prewake.handleClips(clips.slice(0, 2));
    await Bun.sleep(20);
    expect(look).toHaveBeenCalledTimes(1);
  });

  test("deleting a clip deletes its recording; others stay", async () => {
    const t = await setup();
    const a = await t.clip("near_miss", END - 9000);
    const b = await t.clip("near_miss");
    await t.prewake.process(a);
    await t.prewake.process(b);
    const shaA = t.context(a)?.audio_sha256 as string;
    const shaB = t.context(b)?.audio_sha256 as string;
    expect(t.contexts.sweep()).toBe(0);

    t.db.run("DELETE FROM clips WHERE id = ?", [a.id]);
    expect(t.context(a)).toBeNull();
    expect(t.contexts.sweep()).toBe(1);
    expect(await t.blobs.file(shaA).exists()).toBe(false);
    expect(t.contextBlobs()).toEqual([shaB]);
    expect(await t.blobs.file(shaB).exists()).toBe(true);
    // Never a clip's own audio, even one whose clip is gone.
    expect(await t.blobs.file(a.audio_sha256).exists()).toBe(true);
  });

  test("start-up clears what a crash left between the blob's row and the clip's", async () => {
    const t = await setup();
    const { sha256, size } = await t.blobs.put(encodeWav(new Int16Array(1600)));
    insertContextBlob(t.db, { sha256, size, at: "t" });
    t.contexts.start();
    t.contexts.stop();
    expect(t.contextBlobs()).toEqual([]);
    expect(await t.blobs.file(sha256).exists()).toBe(false);
  });
});

describe("context recordings over the API", () => {
  test("the clip says what was saved, and its audio needs the same sign-in", async () => {
    const t = await setup();
    const saved = await t.clip("fired");
    await t.prewake.process(saved);
    const failed = await t.clip(
      "near_miss",
      END - 5000,
      synthesize({ kind: "bursts", seed: 3, syllables: 4 }),
    );
    await t.prewake.process(failed);
    const none = await t.clip("near_miss", END - 12_000);

    const { clips } = await (await t.request("/api/v1/clips")).json();
    const of = (c: ClipRow) => clips.find((x: { id: string }) => x.id === c.id).context;
    expect(of(none)).toBeNull();
    expect(of(failed)).toMatchObject({
      status: "not_saved",
      reason: "match_failed",
      audioUrl: null,
      afterMs: null,
    });
    const url = `/api/v1/clips/${saved.id}/context/audio`;
    expect(of(saved)).toMatchObject({
      status: "saved",
      reason: null,
      audioOrigin: "rtsp_aac_32k",
      audioUrl: url,
      audioSha256: t.context(saved)?.audio_sha256,
      durationMs: 6000,
      beforeMs: 2000,
      afterMs: 1000,
      clipStartSample: 32_000,
      clipEndSample: 80_000,
    });
    const one = await (await t.request(`/api/v1/clips/${saved.id}`)).json();
    expect(one.clip.context).toEqual(of(saved));

    const res = await t.request(url);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("audio/wav");
    expect(res.headers.get("Cache-Control")).toStartWith("private");
    const bytes = await res.arrayBuffer();
    expect(bytes.byteLength).toBe(44 + 96_000 * 2);
    expect(new Bun.CryptoHasher("sha256").update(bytes).digest("hex")).toBe(of(saved).audioSha256);
    const part = await t.api.request(`http://localhost${url}`, {
      headers: { Cookie: t.cookie ?? "", Range: "bytes=0-99" },
    });
    expect(part.status).toBe(206);
    expect(part.headers.get("Content-Range")).toBe(`bytes 0-99/${44 + 96_000 * 2}`);
    const download = await t.request(`${url}?download=1`);
    expect(download.headers.get("Content-Disposition")).toContain("-context.wav");

    expect((await t.request(`/api/v1/clips/${failed.id}/context/audio`)).status).toBe(404);
    expect((await t.request("/api/v1/clips/nope/context/audio")).status).toBe(404);
    // A file lost from the disk is not found, not a server error.
    t.blobs.remove(of(saved).audioSha256);
    expect((await t.request(url)).status).toBe(404);
    t.blobs.remove(saved.audio_sha256);
    expect((await t.request(`/api/v1/clips/${saved.id}/audio`)).status).toBe(404);
    t.signOutLocally();
    expect((await t.request(url)).status).toBe(401);
    expect((await t.request(`/api/v1/clips/${saved.id}/audio`)).status).toBe(401);
  });

  test("judges hear only the original, and a recording asks for no new judging", async () => {
    const t = await setup();
    const clip = await t.clip("fired");
    const worker = (path: string, json?: unknown) =>
      t.api.request(`http://localhost/api/worker/v1${path}`, {
        method: json === undefined ? "GET" : "POST",
        headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
        body: json === undefined ? undefined : JSON.stringify(json),
      });
    const claim = async () =>
      (await (
        await worker("/jobs/claim", {
          protocol: 4,
          worker: { name: "w", version: "0.6.0" },
          types: [{ id: "stt", version: "v1", name: "S", kind: "speech_to_text", wakeWords: null }],
          max: 8,
          waitSeconds: 0,
        })
      ).json()) as { jobs: { id: string; clipId: string; judges: { instance: string }[] }[] };
    const [job] = (await claim()).jobs;
    if (!job) throw new Error("no job");
    await t.prewake.process(clip);
    expect(t.context(clip)?.reason).toBeNull();
    const heard = await (await worker(`/clips/${clip.id}/audio`)).bytes();
    expect(heard).toEqual(await t.blobs.file(clip.audio_sha256).bytes());

    const row = `INSERT INTO judge_results (clip_id, instance_id, type, version, fingerprint,
        verdict, duration_ms, worker, judged_at)
      SELECT 'clip-1', id, type, 'v1', fingerprint, 'yes', 5, 'w', 't'
      FROM judge_instances WHERE id = 'stt'`;
    t.db.run(row);
    t.db.run("DELETE FROM judge_leases");
    const results = t.db.query("SELECT * FROM judge_results").all();
    const late = await t.clip("near_miss", END - 9000);
    expect((await claim()).jobs.map((j) => j.clipId)).toEqual([late.id]);
    await t.prewake.process(late);
    expect((await claim()).jobs).toEqual([]);
    expect(t.db.query("SELECT * FROM judge_results").all()).toEqual(results);
  });
});

test("from a real RTSPS connection to a stored recording", async () => {
  const cert = await makeCertificate();
  const units = noiseUnits(speechLikeLevels(200, 7)); // 12.8 s
  const camera = createFakeRtsp({
    tls: cert,
    username: "stream",
    password: "stream-password",
    units,
  });
  const port = await camera.listen();
  const t = await testApi({ fetch: createFakeKiosk().fetch });
  cleanup.push(() => camera.close());
  cleanup.push(() => t.rtsp.stop());
  await t.setUp();
  const res = await t.request("/api/v1/devices", {
    json: {
      name: "Test device",
      baseUrl: "http://127.0.0.1:2324",
      password: "dev",
      rtsp: {
        enabled: true,
        port,
        username: "stream",
        password: "stream-password",
        tlsFingerprintSha256: cert.fingerprintSha256,
        contextRecordings: true,
      },
    },
  });
  const device = await res.json();
  expect(device.rtsp.contextRecordings).toBe(true);
  const wait = async (check: () => boolean) => {
    for (let i = 0; i < 600 && !check(); i++) await Bun.sleep(5);
    expect(check()).toBe(true);
  };
  await wait(() => camera.playing === 1);
  camera.sendFrames(200);
  await wait(() => t.rtsp.ring(device.id)?.frames === 200);
  // The whole stream arrived just now, so it ends now; the clip ends 1.5 s earlier.
  const decoded = decodeAdts(toAdts(units, CONFIG)).pcm;
  const end = decoded.length - 24_000;
  const wav = encodeWav(decoded.slice(end - 48_000, end));
  const clip = await storeClip(
    t,
    "live",
    "near_miss",
    Date.now() - 1500,
    wav,
    Date.now(),
    device.id,
  );
  t.prewake.handleClips([clip]);
  await wait(() => getContext(t.db, "live") !== null);
  const c = getContext(t.db, "live");
  expect(c).toMatchObject({ reason: null, clip_end_sample: 80_000, total_samples: 96_000 });
  expect(await pcm(await t.blobs.file(c?.audio_sha256 ?? "").arrayBuffer())).toEqual(
    decoded.slice(end - 80_000, end + 16_000),
  );
});
