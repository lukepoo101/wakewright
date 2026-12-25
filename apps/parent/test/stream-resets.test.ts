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

/** The wait between a reset's start and the next one allowed, to the second. */
const about = (r: { startedAt: string; nextAllowedAt: string }) =>
  Math.round((Date.parse(r.nextAllowedAt) - Date.parse(r.startedAt)) / 1000) * 1000;

async function setUp(options: { resetHelps?: boolean; autoReset?: boolean } = {}) {
  const cert = await makeCertificate();
  const camera = createFakeRtsp({ tls: cert, username: "viewer", password: "secret-42" });
  const port = await camera.listen();
  let ahead = 0;
  let step = 0;
  // Time passes for both clocks (advance); only the wall clock can be stepped.
  const monotonic = () => Date.now() + ahead;
  const wall = () => monotonic() + step;
  const kiosk: FakeKiosk = createFakeKiosk({
    now: monotonic,
    onCameraStream: (on) => {
      if (on && options.resetHelps !== false) camera.faults.unavailable = false;
    },
  });
  // Lets a test fail or watch single requests to the tablet.
  const hook: {
    before: ((body: string) => void) | null;
    after: ((body: string) => void) | null;
    /** Rewrites an answer of the tablet's API. */
    // biome-ignore lint/suspicious/noExplicitAny: any answer of the API
    answer: ((path: string, json: any) => unknown) | null;
  } = { before: null, after: null, answer: null };
  const paths: string[] = [];
  const lines: string[] = [];
  const t = await testApi({
    ringNow: wall,
    monotonic,
    log: createLogger("debug", {}, (line) => lines.push(line)),
    fetch: (async (url: URL, init: RequestInit) => {
      const body = init.method === "PATCH" ? String(init.body) : "";
      if (body) hook.before?.(body);
      const answer = await kiosk.fetch(url, init);
      if (body) hook.after?.(body);
      const path = new URL(url).pathname;
      paths.push(`${new URL(url).hostname} ${init.method} ${path}`);
      if (hook.answer && answer.ok) {
        return Response.json(hook.answer(path, await answer.json()), { status: answer.status });
      }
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
  const stepClock = (ms: number) => {
    step += ms;
  };
  /** The parent starts again on the same database, with a new monotonic clock. */
  const restart = () => {
    const fresh = new StreamResets({
      db: t.db,
      devices: t.devices,
      rtsp: t.rtsp,
      log: createLogger("debug", {}, (line) => lines.push(line)),
      now: wall,
      monotonic: () => monotonic() - 1e9,
      offMs: 0,
    });
    cleanup.push(() => fresh.stop());
    return fresh;
  };
  const logins = () => paths.filter((x) => x.endsWith("/api/login")).length;
  /** The camera drops out and every viewer gets 503, for `ms`. */
  async function stuck(ms = UNAVAILABLE_MS) {
    camera.faults.unavailable = true;
    camera.dropClients();
    await until(() => t.rtsp.unavailableForMs(id) !== null);
    advance(ms);
  }
  const body = async () => {
    const list = await (await t.request("/api/v1/devices")).json();
    return list.devices[0];
  };
  const patch = (json: object) => t.request(`/api/v1/devices/${id}`, { method: "PATCH", json });
  await until(connected);
  return {
    ...{ t, id, kiosk, camera, hook, lines, paths, rtsp, row, connected },
    ...{ advance, stepClock, restart, logins, stuck, body, patch },
  };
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
    await until(() => s.t.rtsp.unavailableForMs(s.id) === null);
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
    await until(() => s.t.rtsp.unavailableForMs(s.id) !== null);
    await s.t.streamResets.tick();
    const first = (await s.body()).streamReset;
    expect(first.outcome).toBe("not_helped");
    expect(about(first)).toBe(2 * MIN_INTERVAL_MS);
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
        `INSERT INTO stream_resets (id, device_id, target_json, state, unavailable_since,
           started_at, on_confirmed_at, outcome)
         VALUES (?, ?, '{}', 'done', 't', ?, 't', 'not_helped')`,
        [`more-${i}`, s.id, new Date().toISOString()],
      );
    }
    const restarted = s.restart().latest(s.id);
    const wait = Date.parse(restarted?.nextAllowedAt ?? "") - Date.now();
    expect(Math.abs(wait - MAX_INTERVAL_MS)).toBeLessThan(5000);
  });
});

type SetUp = Awaited<ReturnType<typeof setUp>>;

/** What a crash right after "off" leaves behind. */
function crashAfterOff(s: SetUp, startedAt = Date.now()) {
  const at = new Date(startedAt).toISOString();
  insertReset(s.t.db, {
    id: "r1",
    deviceId: s.id,
    targetJson: JSON.stringify({ source: s.row().source, config: JSON.parse(s.row().config_json) }),
    unavailableSince: at,
    at,
  });
  s.kiosk.setSettings({ cameraStream: false });
}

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
    // Not before a late "off" can no longer come: the 2 s timeout and 5 s more.
    s.advance(6000);
    await s.t.streamResets.tick();
    expect(s.kiosk.writes).toEqual([OFF]);
    s.advance(1500);
    await s.t.streamResets.tick();
    expect(s.kiosk.writes).toEqual([OFF, ON]);
    expect(s.kiosk.settings.cameraStream).toBe(true);
  });

  test("a crash between off and on is finished at start-up", async () => {
    const s = await setUp();
    crashAfterOff(s);
    s.restart().start();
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

describe("the tablet that was switched off", () => {
  for (const [what, change] of [
    ["an address change that was being tested", { password: "dev" }],
    ["an address change with the test skipped", { skipTest: true, password: "dev" }],
  ] as const) {
    test(`is turned on again despite ${what}`, async () => {
      const s = await setUp();
      await s.stuck();
      // The change passes its first check, then waits for the new address while
      // the reset begins and the old tablet goes away after "off".
      const gate = Promise.withResolvers<void>();
      const asked = Promise.withResolvers<void>();
      const connect = s.t.devices.test.bind(s.t.devices);
      s.t.devices.test = async (...args) => {
        asked.resolve();
        await gate.promise;
        return connect(...args);
      };
      const moving = s.patch({ baseUrl: "http://127.0.0.2:2324", ...change });
      await asked.promise;
      s.hook.after = () => {
        s.kiosk.faults.offline = true;
        s.hook.after = null;
      };
      await s.t.streamResets.tick();
      s.kiosk.faults.offline = false;
      gate.resolve();
      const res = await moving;
      expect(res.status).toBe(409);
      expect((await res.json()).error).toBe("stream_reset");
      expect(JSON.parse(s.row().config_json).baseUrl).toBe("http://127.0.0.1:2324");
      expect(
        s.t.db.query("SELECT count(*) AS n FROM secrets WHERE kind = 'device_password'").get(),
      ).toEqual({ n: 1 });
      s.advance(6000);
      await s.t.streamResets.tick();
      expect(s.kiosk.settings.cameraStream).toBe(true);
    });
  }

  test("is the one stored with the reset, whatever the device's address says", async () => {
    const s = await setUp();
    crashAfterOff(s);
    s.t.db.run(`UPDATE devices SET config_json = '{"baseUrl":"http://127.0.0.2:2324"}'`);
    s.paths.length = 0;
    await s.restart().tick();
    expect(s.kiosk.writes).toEqual([ON]);
    expect(s.paths.every((x) => x.startsWith("127.0.0.1 "))).toBe(true);
  });

  test("is not switched off when its address changed while it was being asked", async () => {
    const s = await setUp();
    await s.stuck();
    s.hook.answer = (path, json) => {
      if (path === "/api/settings") {
        s.t.db.run(`UPDATE devices SET config_json = '{"baseUrl":"http://127.0.0.2:2324"}'`);
      }
      return json;
    };
    await s.t.streamResets.tick();
    expect(s.kiosk.writes).toEqual([]);
  });

  test("moves only once a collection session that began meanwhile has ended", async () => {
    const s = await setUp();
    const connect = s.t.devices.test.bind(s.t.devices);
    s.t.devices.test = async (...args) => {
      const report = await connect(...args);
      await s.t.sessions.startSession(s.row(), {
        deviceId: s.id,
        limitSeconds: 60,
        note: null,
        userId: null,
      });
      return report;
    };
    const res = await s.patch({ baseUrl: "http://127.0.0.2:2324", password: "dev" });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("collection_session");
    await s.t.sessions.stop();
  });
});

describe("a tablet that is not ready", () => {
  test("is left alone just after its app started", async () => {
    const s = await setUp();
    await s.stuck();
    s.hook.answer = (path, json) =>
      path === "/api/health" ? { ...json, uptime: { app: 60, device: 9999 } } : json;
    await s.t.streamResets.tick();
    expect(s.kiosk.writes).toEqual([]);
    expect(s.lines.join()).toContain("its app started a moment ago");
  });

  test("is left alone during a collection session", async () => {
    const s = await setUp();
    await s.stuck();
    await s.t.sessions.startSession(s.row(), {
      deviceId: s.id,
      limitSeconds: 60,
      note: null,
      userId: null,
    });
    const before = s.kiosk.writes.length;
    await s.t.streamResets.tick();
    expect(s.kiosk.writes).toHaveLength(before);
    expect(recentResets(s.t.db, s.id, 5)).toEqual([]);
  });

  test("and an app without the setting are looked at less and less often, logged once", async () => {
    const s = await setUp();
    await s.stuck();
    s.hook.answer = (path, json) =>
      path === "/api/settings"
        ? { ...json, settings: json.settings.filter((x: { key: string }) => x.key !== KEY) }
        : json;
    s.paths.length = 0;
    // Six hours, looked at every minute.
    for (let i = 0; i < 360; i++) {
      await s.t.streamResets.tick();
      s.advance(60_000);
    }
    expect(s.kiosk.writes).toEqual([]);
    const looks = s.paths.filter((x) => x.endsWith("/api/health")).length;
    expect(looks).toBeGreaterThan(5);
    expect(looks).toBeLessThan(14);
    expect(s.logins()).toBe(1);
    const logged = s.lines.filter((l) => l.includes("not resetting") && l.includes('"info"'));
    expect(logged).toHaveLength(1);
  });

  test("is not sent a wrong password again and again", async () => {
    const s = await setUp();
    await s.stuck();
    s.t.devices.password = async () => "wrong";
    s.paths.length = 0;
    for (let i = 0; i < 60; i++) {
      await s.t.streamResets.tick();
      s.advance(60_000);
    }
    expect(s.logins()).toBeLessThanOrEqual(3);
    expect(s.kiosk.writes).toEqual([]);
  });
});

describe("turning streaming on", () => {
  test("uses one login for the whole reset", async () => {
    const s = await setUp();
    await s.stuck();
    s.paths.length = 0;
    await s.t.streamResets.tick();
    expect(s.kiosk.writes).toEqual([OFF, ON]);
    expect(s.logins()).toBe(1);
  });

  test("is tried again while the tablet still reports it off", async () => {
    const s = await setUp();
    await s.stuck();
    // The tablet says yes to "on" but does not keep it.
    s.hook.after = (body) => {
      if (body === JSON.stringify(ON)) s.kiosk.setSettings({ cameraStream: false });
    };
    await s.t.streamResets.tick();
    expect((await s.body()).streamReset).toMatchObject({
      state: "restoring",
      lastError: "The device still reports camera streaming off.",
    });
    s.hook.after = null;
    s.advance(6000);
    await s.t.streamResets.tick();
    expect(s.kiosk.writes).toEqual([OFF, ON, ON]);
    expect((await s.body()).streamReset.state).toBe("watching");
  });

  for (const code of ["auth_failed", "rate_limited"]) {
    test(`backs off for long after ${code}, never gives up, and is tried at once after an edit`, async () => {
      const s = await setUp();
      crashAfterOff(s);
      const real = s.t.devices.password.bind(s.t.devices);
      s.t.devices.password = async () => "wrong";
      if (code === "rate_limited") {
        for (let i = 0; i < 5; i++) {
          await s.kiosk.fetch("http://127.0.0.1:2324/api/login", {
            method: "POST",
            body: JSON.stringify({ password: "wrong" }),
          });
        }
      }
      s.paths.length = 0;
      await s.t.streamResets.tick();
      expect((await s.body()).streamReset.lastError).toContain(
        code === "auth_failed" ? "rejected the password" : "refusing logins",
      );
      for (let i = 0; i < 24 * 6; i++) {
        s.advance(10 * 60_000);
        await s.t.streamResets.tick();
      }
      // A day: still trying, at most about once an hour.
      expect(s.logins()).toBeGreaterThan(18);
      expect(s.logins()).toBeLessThan(30);
      expect(openResets(s.t.db)).toHaveLength(1);

      s.t.devices.password = real;
      s.advance(61_000);
      expect((await s.patch({ password: "dev" })).status).toBe(200);
      await s.t.streamResets.tick();
      expect(s.kiosk.settings.cameraStream).toBe(true);
    });
  }
});

test("a refused 'off' is shown as that, not as a reset", async () => {
  const s = await setUp();
  await s.stuck();
  s.kiosk.faults.rejectKeys.add(KEY);
  await s.t.streamResets.tick();
  expect(s.kiosk.writes).toEqual([OFF]);
  const reset = (await s.body()).streamReset;
  expect(reset).toMatchObject({ state: "done", outcome: "not_switched", attempts: 0 });
  expect(reset.lastError).toContain("refused to switch camera streaming off");
  expect(about(reset)).toBe(2 * MIN_INTERVAL_MS);
  const log = s.lines.join("\n");
  expect(log).toContain("the camera stream was not reset");
  expect(log).not.toContain("confirmed on");
});

describe("a step of the system clock", () => {
  test("does not start a reset early", async () => {
    const s = await setUp({ resetHelps: false });
    await s.stuck(0);
    s.stepClock(24 * MIN_INTERVAL_MS);
    await s.t.streamResets.tick();
    expect(s.kiosk.writes).toEqual([]);

    // Nor the next one, in this run or after a restart.
    s.advance(UNAVAILABLE_MS);
    await s.t.streamResets.tick();
    expect(s.kiosk.writes).toHaveLength(2);
    s.advance(WATCH_MS);
    await until(() => s.t.rtsp.unavailableForMs(s.id) !== null);
    await s.t.streamResets.tick();
    s.stepClock(1000 * MIN_INTERVAL_MS);
    await s.t.streamResets.tick();
    const later = s.restart();
    await later.tick();
    expect(s.kiosk.writes).toHaveLength(2);
    s.advance(MIN_INTERVAL_MS - 60_000);
    await later.tick();
    expect(s.kiosk.writes).toHaveLength(2);
    s.advance(60_000);
    await later.tick();
    expect(s.kiosk.writes).toHaveLength(4);
  });

  test("back in time does not hold up the 'on', nor the next reset for good", async () => {
    const s = await setUp({ resetHelps: false });
    await s.stuck();
    s.hook.after = () => {
      s.kiosk.faults.offline = true;
      s.hook.after = null;
    };
    await s.t.streamResets.tick();
    s.kiosk.faults.offline = false;
    s.stepClock(-1000 * MIN_INTERVAL_MS);
    s.advance(6000);
    await s.t.streamResets.tick();
    expect(s.kiosk.settings.cameraStream).toBe(true);
    s.advance(WATCH_MS);
    await until(() => s.t.rtsp.unavailableForMs(s.id) !== null);
    await s.t.streamResets.tick();
    // Started "in the future" for the next run: it waits the whole time, no more.
    const later = s.restart();
    s.advance(2 * MIN_INTERVAL_MS - 60_000);
    await later.tick();
    expect(s.kiosk.writes).toHaveLength(2);
    s.advance(60_000);
    await later.tick();
    expect(s.kiosk.writes).toHaveLength(4);
  });

  test("before a restart does not hold up an 'on' left open", async () => {
    const s = await setUp();
    crashAfterOff(s, Date.now() + 1000 * MIN_INTERVAL_MS);
    await s.restart().tick();
    expect(s.kiosk.settings.cameraStream).toBe(true);
  });
});

test("a restart while waiting for the stream waits for it again", async () => {
  const s = await setUp({ resetHelps: false });
  await s.stuck();
  await s.t.streamResets.tick();
  s.advance(WATCH_MS);
  const later = s.restart();
  await later.tick();
  expect(openResets(s.t.db)[0]?.state).toBe("watching");
  s.camera.faults.unavailable = false;
  s.t.rtsp.retry(s.id);
  await until(s.connected);
  await later.tick();
  expect(recentResets(s.t.db, s.id, 1)[0]?.outcome).toBe("worked");
});
