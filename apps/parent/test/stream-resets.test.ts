import { afterEach, describe, expect, test } from "bun:test";
import { createFakeKiosk, type FakeKiosk } from "@wakewright/fake-kiosk";
import { createFakeRtsp } from "@wakewright/fake-kiosk/rtsp";
import { makeCertificate } from "@wakewright/fake-kiosk/tls";
import { type DeviceWithCounts, getDevice } from "../src/db/devices.ts";
import { insertReset, openResets, recentResets } from "../src/db/stream-resets.ts";
import { createLogger } from "../src/log.ts";
import {
  MAX_INTERVAL_MS,
  MIN_INTERVAL_MS,
  StreamResets,
  UNAVAILABLE_MS,
  WATCH_MS,
} from "../src/stream-resets.ts";
import { testApi } from "./helpers.ts";

// Automatic camera stream resets (ADR 0024), against a fake tablet whose
// stream answers 503 until it is switched off and on.

const KEY = "camera.rtsp.enabled";
const OFF = { [KEY]: false };
const ON = { [KEY]: true };
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});

async function until(check: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await Bun.sleep(5);
  }
}

async function setUp(options: { resetHelps?: boolean; autoReset?: boolean } = {}) {
  const cert = await makeCertificate();
  const camera = createFakeRtsp({ tls: cert, username: "viewer", password: "secret-42" });
  const port = await camera.listen();
  let ahead = 0;
  const now = () => Date.now() + ahead;
  const kiosk: FakeKiosk = createFakeKiosk({
    now,
    onCameraStream: (on) => {
      if (on && options.resetHelps !== false) camera.faults.unavailable = false;
    },
  });
  // Lets a test fail or watch single requests to the tablet.
  const hook: { before: ((body: string) => void) | null; after: ((body: string) => void) | null } =
    { before: null, after: null };
  const lines: string[] = [];
  const t = await testApi({
    ringNow: now,
    log: createLogger("debug", {}, (line) => lines.push(line)),
    fetch: (async (url: URL, init: RequestInit) => {
      const body = init.method === "PATCH" ? String(init.body) : "";
      if (body) hook.before?.(body);
      const answer = await kiosk.fetch(url, init);
      if (body) hook.after?.(body);
      return answer;
    }) as typeof fetch,
  });
  await t.setUp();
  cleanup.push(() => camera.close());
  cleanup.push(() => t.rtsp.stop());
  cleanup.push(() => t.streamResets.stop());
  const rtsp = (over: object = {}) => ({
    enabled: true,
    port,
    username: "viewer",
    password: "secret-42",
    tlsFingerprintSha256: cert.fingerprintSha256,
    autoReset: options.autoReset ?? true,
    ...over,
  });
  const res = await t.request("/api/v1/devices", {
    json: { name: "Tablet", baseUrl: "http://127.0.0.1:2324", password: "dev", rtsp: rtsp() },
  });
  expect(res.status).toBe(201);
  const id: string = (await res.json()).id;
  const row = () => getDevice(t.db, id) as DeviceWithCounts;
  const connected = () => t.rtsp.status(row()).state === "connected";
  const advance = (ms: number) => {
    ahead += ms;
  };
  /** The camera drops out and every viewer gets 503, for `ms`. */
  async function stuck(ms = UNAVAILABLE_MS) {
    camera.faults.unavailable = true;
    camera.dropClients();
    await until(() => t.rtsp.unavailableSince(id) !== null);
    advance(ms);
  }
  const body = async () => {
    const list = await (await t.request("/api/v1/devices")).json();
    return list.devices[0];
  };
  const patch = (json: object) => t.request(`/api/v1/devices/${id}`, { method: "PATCH", json });
  await until(connected);
  return { t, id, kiosk, camera, hook, lines, rtsp, row, connected, advance, stuck, body, patch };
}

describe("a stuck camera stream", () => {
  test("is switched off and on once, and comes back", async () => {
    const s = await setUp();
    expect((await s.body()).streamReset).toBeNull();
    await s.patch({ rtsp: s.rtsp({ contextRecordings: true }) });
    await until(s.connected);
    const settings = (await s.body()).rtsp;
    await s.stuck();
    await s.t.streamResets.tick();
    expect(s.kiosk.writes).toEqual([OFF, ON]);
    expect(s.kiosk.settings.cameraStream).toBe(true);
    expect((await s.body()).streamReset.state).toBe("watching");
    await until(s.connected);
    await s.t.streamResets.tick();
    expect((await s.body()).streamReset).toMatchObject({
      state: "done",
      outcome: "worked",
      attempts: 0,
      lastError: null,
    });
    // Wakewright's own settings, context recordings among them, are untouched.
    expect(settings.contextRecordings).toBe(true);
    expect((await s.body()).rtsp).toEqual(settings);
    const log = s.lines.join("\n");
    expect(log).toContain("resetting the camera stream");
    expect(log).toContain("camera streaming is confirmed on");
    expect(log).not.toContain("secret-42");
  });

  test("is left alone before 5 minutes, and with the option off", async () => {
    const early = await setUp();
    await early.stuck(UNAVAILABLE_MS - 30_000);
    await early.t.streamResets.tick();
    expect(early.kiosk.writes).toEqual([]);

    const off = await setUp({ autoReset: false });
    await off.stuck();
    await off.t.streamResets.tick();
    expect(off.kiosk.writes).toEqual([]);
    expect((await off.body()).rtsp.autoReset).toBe(false);
  });

  test("starts the wait again after any other failure", async () => {
    const s = await setUp();
    await s.stuck();
    await s.camera.close();
    await until(() => s.t.rtsp.unavailableSince(s.id) === null);
    await s.t.streamResets.tick();
    expect(s.kiosk.writes).toEqual([]);
  });

  test("is left alone when the owner turned streaming or the camera off", async () => {
    for (const change of [{ cameraStream: false }, { camera: false }]) {
      const s = await setUp();
      await s.stuck();
      s.kiosk.setSettings(change);
      await s.t.streamResets.tick();
      expect(s.kiosk.writes).toEqual([]);
      expect(openResets(s.t.db)).toEqual([]);
    }
  });

  test("is left alone while the tablet's API does not answer, then reset", async () => {
    const s = await setUp();
    await s.stuck();
    s.kiosk.faults.offline = true;
    await s.t.streamResets.tick();
    expect(recentResets(s.t.db, s.id, 5)).toEqual([]);
    s.kiosk.faults.offline = false;
    s.advance(61_000);
    await s.t.streamResets.tick();
    expect(s.kiosk.writes).toEqual([OFF, ON]);
  });

  test("is left alone while collection is paused", async () => {
    const s = await setUp();
    await s.stuck();
    await s.t.request("/api/v1/collection", { method: "PUT", json: { paused: true } });
    await s.t.streamResets.tick();
    expect(s.kiosk.writes).toEqual([]);
  });

  test("is not reset if the option goes off while the tablet is being asked", async () => {
    const s = await setUp();
    await s.stuck();
    s.kiosk.faults.slowMs = 30;
    const pass = s.t.streamResets.tick();
    await s.patch({ rtsp: s.rtsp({ autoReset: false }) });
    await pass;
    expect(s.kiosk.writes).toEqual([]);
  });

  test("is reset at most once an hour, and less often while that does not help", async () => {
    const s = await setUp({ resetHelps: false });
    await s.stuck();
    await s.t.streamResets.tick();
    expect(s.kiosk.writes).toHaveLength(2);
    // The stream answers 503 again once streaming is on.
    s.advance(WATCH_MS);
    await until(() => s.t.rtsp.unavailableSince(s.id) !== null);
    await s.t.streamResets.tick();
    const first = (await s.body()).streamReset;
    expect(first.outcome).toBe("not_helped");
    expect(Date.parse(first.nextAllowedAt) - Date.parse(first.startedAt)).toBe(2 * MIN_INTERVAL_MS);
    s.advance(MIN_INTERVAL_MS);
    await s.t.streamResets.tick();
    expect(s.kiosk.writes).toHaveLength(2);
    s.advance(MIN_INTERVAL_MS);
    await s.t.streamResets.tick();
    expect(s.kiosk.writes).toHaveLength(4);
    // Many in a row: never further apart than a day.
    s.t.db.run(
      "UPDATE stream_resets SET state = 'done', outcome = 'not_helped' WHERE state = 'watching'",
    );
    for (let i = 0; i < 6; i++) {
      s.t.db.run(
        `INSERT INTO stream_resets (id, device_id, state, unavailable_since, started_at,
           on_confirmed_at, outcome) VALUES (?, ?, 'done', 't', '2026-01-01T00:00:00.000Z', 't', 'not_helped')`,
        [`old-${i}`, s.id],
      );
    }
    const last = s.t.streamResets.latest(s.id);
    expect(Date.parse(last?.nextAllowedAt ?? "") - Date.parse(last?.reset.started_at ?? "")).toBe(
      MAX_INTERVAL_MS,
    );
  });
});

describe("streaming is never left off", () => {
  test("a failed 'on' is retried until the tablet reports it on, even with the option off", async () => {
    const s = await setUp();
    await s.stuck();
    // The tablet goes away right after "off".
    s.hook.after = () => {
      s.kiosk.faults.offline = true;
      s.hook.after = null;
    };
    await s.t.streamResets.tick();
    expect(s.kiosk.settings.cameraStream).toBe(false);
    const status = (await s.body()).streamReset;
    expect(status).toMatchObject({ state: "restoring", attempts: 1 });
    expect(status.lastError).toContain("Cannot connect");

    // Turning the ring off, pausing, removing or moving the device does not stop it.
    expect((await s.t.request(`/api/v1/devices/${s.id}`, { method: "DELETE" })).status).toBe(409);
    expect((await s.patch({ baseUrl: "http://127.0.0.2:2324", skipTest: true })).status).toBe(409);
    expect((await s.patch({ rtsp: s.rtsp({ enabled: false }) })).status).toBe(200);
    await s.t.request("/api/v1/collection", { method: "PUT", json: { paused: true } });
    s.advance(6000);
    await s.t.streamResets.tick();
    expect((await s.body()).streamReset.attempts).toBe(2);
    s.kiosk.faults.offline = false;
    s.advance(60_000);
    await s.t.streamResets.tick();
    expect(s.kiosk.settings.cameraStream).toBe(true);
    // The ring is off, so whether it helped is not known.
    s.advance(WATCH_MS);
    await s.t.streamResets.tick();
    expect((await s.body()).streamReset).toMatchObject({ state: "done", outcome: "unknown" });
  });

  test("a refused 'on' is retried", async () => {
    const s = await setUp();
    await s.stuck();
    s.hook.after = () => s.kiosk.faults.rejectKeys.add(KEY);
    await s.t.streamResets.tick();
    expect((await s.body()).streamReset.lastError).toContain("refused");
    s.hook.after = null;
    s.kiosk.faults.rejectKeys.clear();
    s.advance(6000);
    await s.t.streamResets.tick();
    expect(s.kiosk.settings.cameraStream).toBe(true);
  });

  test("an 'off' whose answer was lost is followed by 'on'", async () => {
    const s = await setUp();
    await s.stuck();
    s.hook.after = () => {
      s.hook.after = null;
      throw new TypeError("The socket connection was closed unexpectedly.");
    };
    await s.t.streamResets.tick();
    expect(s.kiosk.settings.cameraStream).toBe(false);
    s.advance(15_000);
    await s.t.streamResets.tick();
    expect(s.kiosk.writes).toEqual([OFF, ON]);
    expect(s.kiosk.settings.cameraStream).toBe(true);
  });

  test("a crash between off and on is finished at start-up", async () => {
    const s = await setUp();
    const at = new Date().toISOString();
    insertReset(s.t.db, {
      id: "r1",
      deviceId: s.id,
      unavailableSince: at,
      at,
      nextTryAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    s.kiosk.setSettings({ cameraStream: false });
    const restarted = new StreamResets({
      db: s.t.db,
      devices: s.t.devices,
      rtsp: s.t.rtsp,
      log: createLogger("error", {}, () => {}),
    });
    cleanup.push(() => restarted.stop());
    restarted.start();
    await until(() => s.kiosk.settings.cameraStream);
    expect(s.kiosk.writes).toEqual([ON]);
    await until(() => openResets(s.t.db)[0]?.state === "watching");
  });
});

test("the option goes off with the ring, a new port and a new address", async () => {
  const s = await setUp();
  const { password: _, autoReset: __, ...keep } = s.rtsp() as Record<string, unknown>;
  expect((await (await s.patch({ rtsp: keep })).json()).rtsp.autoReset).toBe(true);
  const moved = await s.patch({ rtsp: s.rtsp({ port: 9554, autoReset: undefined }) });
  expect((await moved.json()).rtsp.autoReset).toBe(false);
  await s.patch({ rtsp: s.rtsp() });
  const off = await s.patch({ rtsp: s.rtsp({ enabled: false }) });
  expect((await off.json()).rtsp.autoReset).toBe(false);
  await s.patch({ rtsp: s.rtsp() });
  const address = await s.patch({ baseUrl: "http://127.0.0.2:2324", password: "dev" });
  expect((await address.json()).rtsp.autoReset).toBe(false);
});
