import { describe, expect, test } from "bun:test";
import { createFakeKiosk } from "@wakewright/fake-kiosk";
import { insertClip } from "../src/db/clips.ts";
import { insertResult, type Verdict } from "../src/db/judging.ts";
import { implicitRetryMiss, type RetryClip } from "../src/retry.ts";
import { testApi } from "./helpers.ts";

// Implicit retry misses (src/retry.ts): a near miss or uncertain clip
// followed 1 to 8 s later, on the same device and wake word, by a fired
// clip the judges say yes to.

const T0 = Date.parse("2026-11-20T09:00:00Z");
const at = (ms: number) => new Date(T0 + ms).toISOString();

describe("implicit retry miss: the rule", () => {
  const clip = (over: Partial<RetryClip> & { id: string }): RetryClip => ({
    deviceId: "kitchen",
    wakeWord: "alexa",
    capturedAt: at(0),
    kind: "near_miss",
    outcome: "waiting",
    ...over,
  });
  const near = clip({ id: "near" });
  const retry = clip({ id: "retry", kind: "fired", outcome: "yes", capturedAt: at(2_500) });

  test("(a) a near miss retried 2.5 s later on the same device", () => {
    expect(implicitRetryMiss(near, [near, retry])).toBe(true);
  });

  test("(b) a fired yes on another device does not count", () => {
    expect(implicitRetryMiss(near, [{ ...retry, deviceId: "lounge" }])).toBe(false);
  });

  test("(c) 15 s later is not a retry", () => {
    expect(implicitRetryMiss(near, [{ ...retry, capturedAt: at(15_000) }])).toBe(false);
  });

  test("(d) a retry the judges say no to does not count", () => {
    expect(implicitRetryMiss(near, [{ ...retry, outcome: "no" }])).toBe(false);
    expect(implicitRetryMiss(near, [{ ...retry, outcome: "uncertain" }])).toBe(false);
    expect(implicitRetryMiss(near, [{ ...retry, outcome: "waiting" }])).toBe(false);
  });

  test("(e) a fired yes is never a miss itself", () => {
    const again = { ...retry, id: "again", capturedAt: at(5_000) };
    expect(implicitRetryMiss(retry, [retry, again])).toBe(false);
  });

  test("an uncertain clip counts as a possible miss, fired or not", () => {
    const unsure = clip({ id: "unsure", kind: "fired", outcome: "uncertain" });
    expect(implicitRetryMiss(unsure, [retry])).toBe(true);
    const no = clip({ id: "no", kind: "fired", outcome: "no" });
    expect(implicitRetryMiss(no, [retry])).toBe(false);
  });

  test("a pre-wake miss before a fired yes is a possible miss, as a near miss is", () => {
    const prewake = clip({ id: "pw", kind: "pre_wake_miss", outcome: "no" });
    expect(implicitRetryMiss(prewake, [retry])).toBe(true);
    expect(implicitRetryMiss(prewake, [{ ...retry, kind: "pre_wake_miss" }])).toBe(false);
  });

  test("the window is 1 to 8 s after the clip, inclusive, and the wake word must match", () => {
    const after = (ms: number) => [{ ...retry, capturedAt: at(ms) }];
    expect(implicitRetryMiss(near, after(999))).toBe(false);
    expect(implicitRetryMiss(near, after(1_000))).toBe(true);
    expect(implicitRetryMiss(near, after(8_000))).toBe(true);
    expect(implicitRetryMiss(near, after(8_001))).toBe(false);
    // Before the clip is not after it.
    expect(implicitRetryMiss(near, after(-2_500))).toBe(false);
    expect(implicitRetryMiss(near, [{ ...retry, wakeWord: "ALEXA" }])).toBe(true);
    expect(implicitRetryMiss(near, [{ ...retry, wakeWord: "hey_jarvis" }])).toBe(false);
  });
});

describe("implicit retry miss: on clips in the API", () => {
  async function parent() {
    const kitchen = createFakeKiosk({ name: "kitchen", initialClips: 0, now: () => T0 });
    const lounge = createFakeKiosk({ name: "lounge", initialClips: 0, seed: 2, now: () => T0 });
    const fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      return (url.hostname === "kitchen.test" ? kitchen : lounge).fetch(input, init);
    }) as typeof globalThis.fetch;
    const t = await testApi({ fetch, now: () => T0 + 3_600_000 });
    await t.setUp();
    const devices: Record<string, string> = {};
    for (const name of ["kitchen", "lounge"]) {
      const res = await t.request("/api/v1/devices", {
        json: { name, baseUrl: `http://${name}.test:2324`, password: "dev" },
      });
      devices[name] = (await res.json()).id;
    }
    let n = 0;
    // A clip, and the default judges' verdicts on it: speech to text (1.0),
    // then openWakeWord and microWakeWord (0.3 each).
    function clip(
      id: string,
      device: "kitchen" | "lounge",
      ms: number,
      kind: "fired" | "near_miss",
      verdicts: Verdict[] = [],
      wakeWord = "alexa",
    ) {
      n++;
      insertClip(
        t.db,
        {
          id,
          device_id: devices[device] as string,
          source_ref: String(n),
          audio_sha256: "0".repeat(63) + String(n % 10),
          captured_at: at(ms),
          ingested_at: at(ms + 1_000),
          capture_reason: kind,
          wake_word: wakeWord,
          engine: "microWakeWord",
          score: null,
          threshold: null,
          peak_db: null,
          rms_db: null,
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
        { size: 44, mediaType: "audio/wav" },
      );
      for (const [i, verdict] of verdicts.entries()) {
        const instance = ["stt", "openwakeword", "microwakeword"][i] as string;
        insertResult(t.db, {
          clip_id: id,
          instance_id: instance,
          type: instance,
          version: "test+1",
          fingerprint: "test",
          verdict,
          score: null,
          threshold: null,
          transcript: null,
          detail: null,
          duration_ms: 1,
          worker: "w1",
          judged_at: at(ms + 2_000),
        });
      }
    }
    return { ...t, clip };
  }

  const MIN = 60_000;

  test("each case, in the list and on the clip page", async () => {
    const t = await parent();
    // (a) A near miss, then a fired yes 2.5 s later on the same device.
    t.clip("a-near", "kitchen", 0, "near_miss");
    t.clip("a-retry", "kitchen", 2_500, "fired", ["yes"]);
    // (b) The fired yes is on another device.
    t.clip("b-near", "kitchen", 10 * MIN, "near_miss");
    t.clip("b-other", "lounge", 10 * MIN + 2_500, "fired", ["yes"]);
    // (c) The fired yes is 15 s later.
    t.clip("c-near", "kitchen", 20 * MIN, "near_miss");
    t.clip("c-late", "kitchen", 20 * MIN + 15_000, "fired", ["yes"]);
    // (d) The judges say no to the fired clip.
    t.clip("d-near", "kitchen", 30 * MIN, "near_miss");
    t.clip("d-no", "kitchen", 30 * MIN + 2_500, "fired", ["no"]);
    // An uncertain fired clip, (1 - 0.6) / 1.6 = 0.25, then a fired yes.
    t.clip("u-unsure", "kitchen", 40 * MIN, "fired", ["yes", "no", "no"]);
    t.clip("u-retry", "kitchen", 40 * MIN + 4_000, "fired", ["yes"]);
    // Another wake word.
    t.clip("w-near", "kitchen", 50 * MIN, "near_miss", [], "hey_jarvis");
    t.clip("w-retry", "kitchen", 50 * MIN + 2_500, "fired", ["yes"]);

    const res = await t.request("/api/v1/clips?pageSize=100");
    expect(res.status).toBe(200);
    const { clips } = (await res.json()) as {
      clips: { id: string; implicitRetryMiss: boolean; judging: { outcome: string } }[];
    };
    const flagged = Object.fromEntries(clips.map((c) => [c.id, c.implicitRetryMiss]));
    expect(flagged).toEqual({
      "a-near": true,
      "a-retry": false, // (e) a fired yes is never a miss itself
      "b-near": false,
      "b-other": false,
      "c-near": false,
      "c-late": false,
      "d-near": false,
      "d-no": false,
      "u-unsure": true,
      "u-retry": false,
      "w-near": false,
      "w-retry": false,
    });
    expect(clips.find((c) => c.id === "u-unsure")?.judging.outcome).toBe("uncertain");

    // A filtered page of near misses spread over an hour: each looks only
    // in its own window, and the fired clips are not on the page.
    const near = await (await t.request("/api/v1/clips?kind=near_miss&pageSize=100")).json();
    expect(
      Object.fromEntries(
        near.clips.map((c: { id: string; implicitRetryMiss: boolean }) => [
          c.id,
          c.implicitRetryMiss,
        ]),
      ),
    ).toEqual({
      "a-near": true,
      "b-near": false,
      "c-near": false,
      "d-near": false,
      "w-near": false,
    });

    // Paged one at a time, each clip still finds its retry.
    const one = await (await t.request("/api/v1/clips?pageSize=1&page=12")).json();
    expect(one.clips).toMatchObject([{ id: "a-near", implicitRetryMiss: true }]);
    for (const [id, expected] of [
      ["a-near", true],
      ["a-retry", false],
      ["b-near", false],
      ["c-near", false],
      ["d-near", false],
      ["u-unsure", true],
    ] as const) {
      const detail = await (await t.request(`/api/v1/clips/${id}`)).json();
      expect([id, detail.clip.implicitRetryMiss]).toEqual([id, expected]);
    }
  });

  test("it follows the outcome: a retry the judges later say no to stops counting", async () => {
    const t = await parent();
    t.clip("near", "kitchen", 0, "near_miss");
    t.clip("retry", "kitchen", 2_500, "fired", ["yes"]);
    const flag = async () =>
      (await (await t.request("/api/v1/clips/near")).json()).clip.implicitRetryMiss;
    expect(await flag()).toBe(true);
    // Speech to text's weight drops below the minimum: not enough evidence.
    await t.request("/api/v1/judges/stt", { method: "PATCH", json: { weight: 0.5 } });
    expect(await flag()).toBe(false);
  });
});
