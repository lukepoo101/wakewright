import { afterEach, describe, expect, test } from "bun:test";
import { createFakeKiosk } from "@wakewright/fake-kiosk";
import { createFakeRtsp, type FakeRtsp } from "@wakewright/fake-kiosk/rtsp";
import { makeCertificate, type TestCertificate } from "@wakewright/fake-kiosk/tls";
import { getDevice } from "../src/db/devices.ts";
import { STALE_MS } from "../src/kiosk/rtsp-manager.ts";
import { createLogger } from "../src/log.ts";
import { testApi } from "./helpers.ts";

// The pre-wake ring through the API: settings, the encrypted password,
// status, the connection test, and the lifecycle (pause, turn off, remove)
// that closes the connection and zeroes the ring at once (ADR 0022).

const RTSP_USER = "wakewright";
const RTSP_PASSWORD = "camera-secret-42";
// The device's HTTP side is the in-process fake; its RTSPS side listens on
// 127.0.0.1, the host the ring derives from this address.
const BASE = "http://127.0.0.1:2324";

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

async function setUp() {
  const cert: TestCertificate = await makeCertificate();
  const camera: FakeRtsp = createFakeRtsp({
    tls: cert,
    username: RTSP_USER,
    password: RTSP_PASSWORD,
  });
  const port = await camera.listen();
  const lines: string[] = [];
  const kiosk = createFakeKiosk();
  let ahead = 0;
  const t = await testApi({
    ringNow: () => Date.now() + ahead,
    fetch: kiosk.fetch,
    log: createLogger("debug", {}, (line) => lines.push(line)),
  });
  await t.setUp();
  cleanup.push(() => camera.close());
  cleanup.push(() => t.rtsp.stop());
  const rtsp = (over: object = {}) => ({
    enabled: true,
    port,
    username: RTSP_USER,
    password: RTSP_PASSWORD,
    preRollSeconds: 30,
    tlsFingerprintSha256: cert.fingerprintSha256,
    ...over,
  });
  async function add(over: object = {}) {
    const res = await t.request("/api/v1/devices", {
      json: { name: "Kitchen", baseUrl: BASE, password: "dev", rtsp: rtsp(over) },
    });
    return { res, body: await res.json() };
  }
  async function device(id: string) {
    const list = await (await t.request("/api/v1/devices")).json();
    return list.devices.find((d: { id: string }) => d.id === id);
  }
  const patch = (id: string, json: object) =>
    t.request(`/api/v1/devices/${id}`, { method: "PATCH", json });
  const state = (id: string) => {
    const row = getDevice(t.db, id);
    return row ? t.rtsp.status(row).state : null;
  };
  const pause = (paused: boolean) =>
    t.request("/api/v1/collection", { method: "PUT", json: { paused } });
  const advance = (ms: number) => {
    ahead += ms;
  };
  return { t, camera, cert, port, lines, rtsp, add, device, patch, pause, state, advance };
}

describe("pre-wake ring settings", () => {
  test("off by default; existing devices are unchanged", async () => {
    const { t } = await setUp();
    const res = await t.request("/api/v1/devices", {
      json: { name: "Plain", baseUrl: BASE, password: "dev" },
    });
    const body = await res.json();
    expect(body.rtsp).toBeNull();
    expect(body.rtspStatus).toEqual({
      state: "off",
      bufferedSeconds: 0,
      lastError: null,
      connectedSince: null,
    });
  });

  test("saves the settings, encrypts the password and never returns or logs it", async () => {
    const s = await setUp();
    const { res, body } = await s.add();
    expect(res.status).toBe(201);
    expect(body.rtsp).toEqual({
      enabled: true,
      port: s.port,
      username: RTSP_USER,
      passwordSet: true,
      preRollSeconds: 30,
      tlsFingerprintSha256: s.cert.fingerprintSha256,
      contextRecordings: false,
      autoReset: false,
    });
    await until(() => s.camera.playing === 1);
    // Logged just after the camera starts to play.
    await until(() => s.lines.some((l) => l.includes("pre-wake audio connected")));

    const secrets = s.t.db
      .query<{ kind: string; ciphertext: Uint8Array }, []>("SELECT kind, ciphertext FROM secrets")
      .all();
    expect(secrets.map((x) => x.kind).sort()).toEqual(["device_password", "rtsp_password"]);
    for (const x of secrets) {
      expect(Buffer.from(x.ciphertext).toString("latin1")).not.toContain(RTSP_PASSWORD);
    }
    const everything = [
      JSON.stringify(body),
      await (await s.t.request("/api/v1/devices")).text(),
      await (await s.t.request("/api/openapi.json")).text(),
      s.lines.join("\n"),
    ].join("\n");
    expect(everything).not.toContain(RTSP_PASSWORD);
  });

  test("checks the settings: password needed to turn on, ranges, fingerprint, username", async () => {
    const s = await setUp();
    expect((await s.add({ password: undefined })).res.status).toBe(422);
    expect((await s.add({ preRollSeconds: 9 })).res.status).toBe(400);
    expect((await s.add({ preRollSeconds: 61 })).res.status).toBe(400);
    expect((await s.add({ port: 0 })).res.status).toBe(400);
    expect((await s.add({ port: 65536 })).res.status).toBe(400);
    expect((await s.add({ tlsFingerprintSha256: "abc" })).res.status).toBe(400);
    expect((await s.add({ username: "" })).res.status).toBe(400);
    expect((await s.add({ username: 'a"b' })).res.status).toBe(400);
    expect((await s.add({ url: "rtsp://elsewhere/x" })).res.status).toBe(201); // no URL is taken
    const id = s.t.db.query<{ id: string }, []>("SELECT id FROM devices").get()?.id as string;
    expect(Object.keys(getDevice(s.t.db, id) ?? {})).not.toContain("rtsp_url");
  });

  test("accepts a fingerprint with colons and stores it as lowercase hex", async () => {
    const s = await setUp();
    const colons = s.cert.fingerprintSha256.toUpperCase().match(/../g)?.join(":");
    const { body } = await s.add({ tlsFingerprintSha256: colons });
    expect(body.rtsp.tlsFingerprintSha256).toBe(s.cert.fingerprintSha256);
  });

  test("editing keeps the stored password unless a new one is given; null forgets it", async () => {
    const s = await setUp();
    const { body } = await s.add();
    const res = await s.patch(body.id, {
      rtsp: s.rtsp({ password: undefined, preRollSeconds: 45 }),
    });
    expect(res.status).toBe(200);
    expect((await res.json()).rtsp).toMatchObject({ passwordSet: true, preRollSeconds: 45 });
    const kinds = () =>
      s.t.db
        .query<{ kind: string }, []>("SELECT kind FROM secrets ORDER BY kind")
        .all()
        .map((r) => r.kind);
    expect(kinds()).toEqual(["device_password", "rtsp_password"]);

    await s.patch(body.id, { rtsp: s.rtsp({ password: "new-one" }) });
    expect(kinds()).toEqual(["device_password", "rtsp_password"]); // the old one is deleted

    const forgotten = await (await s.patch(body.id, { rtsp: null })).json();
    expect(forgotten.rtsp).toBeNull();
    expect(kinds()).toEqual(["device_password"]);
  });
});

describe("the context recordings setting", () => {
  test("is kept when left out, reconnects nothing, and goes off with the ring", async () => {
    const s = await setUp();
    const { body } = await s.add();
    await until(() => s.camera.playing === 1);
    const ring = s.t.rtsp.ring(body.id);
    const set = async (over: object) =>
      (await (await s.patch(body.id, { rtsp: s.rtsp({ password: undefined, ...over }) })).json())
        .rtsp.contextRecordings;
    expect(await set({ contextRecordings: true })).toBe(true);
    expect(await set({})).toBe(true);
    expect(s.t.rtsp.ring(body.id)).toBe(ring);
    // Off with the ring, and not back on with it.
    expect(await set({ enabled: false, contextRecordings: true })).toBe(false);
    expect(await set({ enabled: true })).toBe(false);
    // Nor kept across a new host, whose stream it was not chosen for.
    expect(await set({ contextRecordings: true })).toBe(true);
    await s.patch(body.id, { baseUrl: "http://localhost:2324" });
    expect(getDevice(s.t.db, body.id)?.rtsp_context).toBe(0);
  });

  test("a new address or port turns it off unless the same request turns it on", async () => {
    const s = await setUp();
    const { body } = await s.add({ contextRecordings: true });
    const stored = () => getDevice(s.t.db, body.id);
    const on = async (json: object) => {
      expect((await s.patch(body.id, json)).status).toBe(200);
      expect(stored()?.rtsp_enabled).toBe(1);
      return stored()?.rtsp_context;
    };
    const again = { rtsp: s.rtsp({ contextRecordings: true }) };
    expect(stored()?.rtsp_context).toBe(1);
    // A new host with a fresh password, saying nothing about recordings.
    expect(await on({ baseUrl: "http://localhost:2324", rtsp: s.rtsp() })).toBe(0);
    expect(await on(again)).toBe(1);
    // A new RTSP port.
    expect(await on({ rtsp: s.rtsp({ port: s.port + 1 }) })).toBe(0);
    expect(await on(again)).toBe(1);
    // The same host at another administration port may be another device too.
    expect(await on({ baseUrl: "http://localhost:2325" })).toBe(0);
    expect(await on(again)).toBe(1);
    // Chosen for the new address in the same request.
    expect(await on({ baseUrl: BASE, ...again })).toBe(1);
    // Saving the same settings changes nothing.
    expect(await on({ baseUrl: BASE, rtsp: s.rtsp() })).toBe(1);
  });
});

describe("a new address or port", () => {
  const kinds = (s: Awaited<ReturnType<typeof setUp>>) =>
    s.t.db
      .query<{ kind: string }, []>("SELECT kind FROM secrets ORDER BY kind")
      .all()
      .map((r) => r.kind);

  test("a new host needs the RTSP password again to stay on", async () => {
    const s = await setUp();
    const { body } = await s.add();
    const res = await s.patch(body.id, {
      baseUrl: "http://localhost:2324",
      rtsp: s.rtsp({ password: undefined }),
    });
    expect(res.status).toBe(422);
    expect((await res.json()).error).toBe("rtsp_password_required");
    const row = getDevice(s.t.db, body.id);
    expect(row?.config_json).toContain("127.0.0.1"); // nothing was saved
  });

  test("a new host with the ring left out turns it off and forgets its password and pin", async () => {
    const s = await setUp();
    const { body } = await s.add();
    await until(() => s.camera.playing === 1);
    const res = await s.patch(body.id, { baseUrl: "http://localhost:2324" });
    expect(res.status).toBe(200);
    const after = await res.json();
    expect(after.rtsp).toMatchObject({
      enabled: false,
      passwordSet: false,
      tlsFingerprintSha256: null,
      username: RTSP_USER,
    });
    expect(after.rtspStatus.state).toBe("off");
    expect(kinds(s)).toEqual(["device_password"]);
    await until(() => s.camera.clients === 0);
  });

  test("a new host with the ring turned off also forgets them", async () => {
    const s = await setUp();
    const { body } = await s.add();
    await s.patch(body.id, {
      baseUrl: "http://localhost:2324",
      rtsp: s.rtsp({ enabled: false, password: undefined }),
    });
    expect(getDevice(s.t.db, body.id)).toMatchObject({
      rtsp_enabled: 0,
      rtsp_secret_id: null,
      rtsp_tls_sha256: null,
    });
    expect(kinds(s)).toEqual(["device_password"]);
  });

  test("a new host with a fresh password stays on", async () => {
    const s = await setUp();
    const { body } = await s.add();
    const res = await s.patch(body.id, { baseUrl: "http://localhost:2324", rtsp: s.rtsp() });
    expect(res.status).toBe(200);
    expect((await res.json()).rtsp).toMatchObject({ enabled: true, passwordSet: true });
  });

  test("a new RTSP port needs the password again", async () => {
    const s = await setUp();
    const { body } = await s.add();
    const res = await s.patch(body.id, { rtsp: s.rtsp({ port: s.port + 1, password: undefined }) });
    expect(res.status).toBe(422);
    expect(getDevice(s.t.db, body.id)?.rtsp_port).toBe(s.port);
    // The same host and port keep the stored password.
    expect((await s.patch(body.id, { rtsp: s.rtsp({ password: undefined }) })).status).toBe(200);
  });

  test("turning it off with a new port forgets the password and pin, so a later step cannot reuse them", async () => {
    const s = await setUp();
    const { body } = await s.add();
    const newPort = s.port + 1;
    const off = await s.patch(body.id, {
      rtsp: s.rtsp({ enabled: false, port: newPort, password: undefined }),
    });
    expect(off.status).toBe(200);
    expect(getDevice(s.t.db, body.id)).toMatchObject({
      rtsp_enabled: 0,
      rtsp_port: newPort,
      rtsp_secret_id: null,
      rtsp_tls_sha256: null,
    });
    expect(kinds(s)).toEqual(["device_password"]);

    // Step two: turning it back on at the new port needs the password.
    const on = await s.patch(body.id, { rtsp: s.rtsp({ port: newPort, password: undefined }) });
    expect(on.status).toBe(422);
    expect((await on.json()).error).toBe("rtsp_password_required");
    // And a test at the new port has no stored password to use.
    const probe = await s.t.request("/api/v1/devices/rtsp/test", {
      json: {
        baseUrl: BASE,
        port: newPort,
        username: RTSP_USER,
        deviceId: body.id,
        tlsFingerprintSha256: s.cert.fingerprintSha256,
      },
    });
    expect(probe.status).toBe(422);
    expect((await probe.json()).error).toBe("rtsp_password_required");
  });

  test("turning it off with a new port and a fresh password keeps the fresh one", async () => {
    const s = await setUp();
    const { body } = await s.add();
    await s.patch(body.id, {
      rtsp: s.rtsp({ enabled: false, port: s.port + 1, password: "for-the-new-port" }),
    });
    expect(getDevice(s.t.db, body.id)?.rtsp_secret_id).not.toBeNull();
    expect(kinds(s)).toEqual(["device_password", "rtsp_password"]);
  });
});

describe("the ring's lifecycle", () => {
  test("connects, buffers audio and reports it", async () => {
    const s = await setUp();
    const { body } = await s.add();
    await until(() => s.camera.playing === 1);
    s.camera.sendFrames(100);
    const ring = s.t.rtsp.ring(body.id);
    await until(() => (ring?.frames ?? 0) === 100);
    const d = await s.device(body.id);
    expect(d.rtspStatus.state).toBe("connected");
    expect(d.rtspStatus.bufferedSeconds).toBeCloseTo(6.4, 1);
    expect(d.rtspStatus.connectedSince).toBeString();
    // Audio only: the video track was never set up.
    expect(s.camera.requests.some((r) => r.uri.includes("trackID=0"))).toBe(false);
  });

  test("pausing collection closes the connection and zeroes the ring at once", async () => {
    const s = await setUp();
    const { body } = await s.add();
    await until(() => s.camera.playing === 1);
    s.camera.sendFrames(50);
    const ring = s.t.rtsp.ring(body.id);
    await until(() => (ring?.frames ?? 0) === 50);

    await s.pause(true);
    // Synchronous: zeroed before the PUT answered.
    expect(ring?.frames).toBe(0);
    expect(ring?.isZeroed()).toBe(true);
    expect(s.t.rtsp.ring(body.id)).toBeNull();
    expect((await s.device(body.id)).rtspStatus.state).toBe("paused");
    await until(() => s.camera.clients === 0);
    s.camera.sendFrames(10);
    await Bun.sleep(30);
    expect(ring?.frames).toBe(0);

    await s.pause(false);
    await until(() => s.camera.playing === 1);
    expect(s.t.rtsp.ring(body.id)).not.toBe(ring);
  });

  test("does not connect while paused, even when turned on", async () => {
    const s = await setUp();
    await s.pause(true);
    const { body } = await s.add();
    await Bun.sleep(50);
    expect(s.camera.clients).toBe(0);
    expect(s.camera.requests).toEqual([]);
    expect(body.rtspStatus.state).toBe("paused");
  });

  test("turning it off or removing the device closes and zeroes it", async () => {
    const s = await setUp();
    const { body } = await s.add();
    await until(() => s.camera.playing === 1);
    s.camera.sendFrames(20);
    let ring = s.t.rtsp.ring(body.id);
    await until(() => (ring?.frames ?? 0) === 20);
    const off = await (await s.patch(body.id, { rtsp: s.rtsp({ enabled: false }) })).json();
    expect(off.rtspStatus.state).toBe("off");
    expect(ring?.isZeroed()).toBe(true);
    await until(() => s.camera.clients === 0);

    await s.patch(body.id, { rtsp: s.rtsp({ enabled: true, password: undefined }) });
    await until(() => s.camera.playing === 1);
    s.camera.sendFrames(20);
    ring = s.t.rtsp.ring(body.id);
    await until(() => (ring?.frames ?? 0) === 20);
    expect((await s.t.request(`/api/v1/devices/${body.id}`, { method: "DELETE" })).status).toBe(
      204,
    );
    expect(ring?.isZeroed()).toBe(true);
    expect(s.t.rtsp.ring(body.id)).toBeNull();
    await until(() => s.camera.clients === 0);
    const kinds = s.t.db.query<{ kind: string }, []>("SELECT kind FROM secrets").all();
    expect(kinds).toEqual([]);
  });

  test("a changed setting reconnects with an empty ring", async () => {
    const s = await setUp();
    const { body } = await s.add();
    await until(() => s.camera.playing === 1);
    s.camera.sendFrames(20);
    const ring = s.t.rtsp.ring(body.id);
    await until(() => (ring?.frames ?? 0) === 20);
    await s.patch(body.id, { rtsp: s.rtsp({ password: undefined, preRollSeconds: 60 }) });
    expect(ring?.isZeroed()).toBe(true);
    await until(() => s.t.rtsp.ring(body.id)?.seconds === 80 && s.camera.playing === 1);
  });

  test("reconnects after the device drops the stream, keeping the audio as a separate run", async () => {
    const s = await setUp();
    const { body } = await s.add();
    await until(() => s.camera.playing === 1);
    s.camera.sendFrames(30);
    const ring = s.t.rtsp.ring(body.id);
    await until(() => (ring?.frames ?? 0) === 30);
    const connections = () => s.camera.requests.filter((r) => r.method === "PLAY").length;
    s.camera.dropClients();
    await until(() => connections() === 2 && s.camera.playing === 1);
    s.camera.sendFrames(10);
    await until(() => (ring?.frames ?? 0) === 40);
    expect(s.t.rtsp.ring(body.id)).toBe(ring);
    expect(ring?.runCount).toBe(2);
    expect((await s.device(body.id)).rtspStatus.state).toBe("connected");
  });

  test("audio no clip can match any more is zeroed when nothing new comes", async () => {
    const s = await setUp();
    const { body } = await s.add();
    await until(() => s.camera.playing === 1);
    s.camera.sendFrames(30);
    const ring = s.t.rtsp.ring(body.id);
    await until(() => (ring?.frames ?? 0) === 30);
    s.t.rtsp.dropStale();
    expect(ring?.frames).toBe(30);
    s.advance(STALE_MS + 5000);
    s.t.rtsp.dropStale();
    expect(ring?.isZeroed()).toBe(true);
    // The same connection carries on filling it.
    s.camera.sendFrames(5);
    await until(() => (ring?.frames ?? 0) === 5);
    expect(s.t.rtsp.ring(body.id)).toBe(ring);
  });

  test("a failure is reported and retried without affecting clip polling", async () => {
    const s = await setUp();
    const { body } = await s.add({ password: "wrong" });
    await until(() => s.camera.requests.length >= 2);
    await until(() => s.state(body.id) === "error");
    const d = await s.device(body.id);
    expect(d.rtspStatus.lastError.code).toBe("auth_failed");
    // Clip collection carries on.
    const outcome = await s.t.collector.pollDevice(body.id);
    expect(outcome.error).toBeUndefined();
    expect(outcome.stored).toBeGreaterThan(0);
  });

  test("a wrong pin is reported and nothing is sent", async () => {
    const s = await setUp();
    const other = await makeCertificate();
    const { body } = await s.add({ tlsFingerprintSha256: other.fingerprintSha256 });
    await until(() => s.state(body.id) === "error");
    expect((await s.device(body.id)).rtspStatus.lastError.code).toBe("tls_pin_mismatch");
    expect(s.camera.requests).toEqual([]);
  });

  test("stopping the manager (shutdown) closes and zeroes every ring", async () => {
    const s = await setUp();
    const { body } = await s.add();
    await until(() => s.camera.playing === 1);
    s.camera.sendFrames(10);
    const ring = s.t.rtsp.ring(body.id);
    await until(() => (ring?.frames ?? 0) === 10);
    s.t.rtsp.stop();
    expect(ring?.isZeroed()).toBe(true);
    await until(() => s.camera.clients === 0);
  });
});

describe("testing RTSPS settings", () => {
  const test_ = (s: Awaited<ReturnType<typeof setUp>>, json: object) =>
    s.t.request("/api/v1/devices/rtsp/test", {
      json: { baseUrl: BASE, port: s.port, username: RTSP_USER, ...json },
    });

  test("an unpinned self-signed certificate is reported with its fingerprint, then pinned", async () => {
    const s = await setUp();
    const first = await (await test_(s, { password: RTSP_PASSWORD })).json();
    expect(first).toEqual({
      ok: false,
      error: { code: "tls_untrusted", message: expect.any(String) },
      fingerprintSha256: s.cert.fingerprintSha256,
    });
    expect(s.camera.requests).toEqual([]);

    const pinned = await (
      await test_(s, { password: RTSP_PASSWORD, tlsFingerprintSha256: first.fingerprintSha256 })
    ).json();
    expect(pinned).toEqual({
      ok: true,
      fingerprintSha256: s.cert.fingerprintSha256,
      trust: "pinned",
      audio: { codec: "MPEG4-GENERIC", sampleRate: 16000, channels: 1, config: "1408" },
    });
    await until(() => s.camera.clients === 0);
  });

  test("reports a wrong password", async () => {
    const s = await setUp();
    const res = await (
      await test_(s, { password: "nope", tlsFingerprintSha256: s.cert.fingerprintSha256 })
    ).json();
    expect(res).toMatchObject({ ok: false, error: { code: "auth_failed" } });
  });

  test("uses a stored password only at the address it was saved for", async () => {
    const s = await setUp();
    const { body } = await s.add();
    const fp = s.cert.fingerprintSha256;
    const ok = await (await test_(s, { deviceId: body.id, tlsFingerprintSha256: fp })).json();
    expect(ok.ok).toBe(true);
    const moved = await test_(s, {
      deviceId: body.id,
      baseUrl: "http://localhost:2324",
      tlsFingerprintSha256: fp,
    });
    expect(moved.status).toBe(422);
    expect((await moved.json()).error).toBe("rtsp_password_required");
    expect((await test_(s, { deviceId: "nope" })).status).toBe(404);
  });

  test("never sends a stored password to another port", async () => {
    const s = await setUp();
    const { body } = await s.add();
    const elsewhere = await test_(s, {
      deviceId: body.id,
      port: s.port + 1,
      tlsFingerprintSha256: s.cert.fingerprintSha256,
    });
    expect(elsewhere.status).toBe(422);
    expect((await elsewhere.json()).error).toBe("rtsp_password_required");
  });
});

describe("OpenAPI", () => {
  test("documents the settings, the status and the test, with the password write-only", async () => {
    const { t } = await setUp();
    const doc = await (await t.request("/api/openapi.json")).json();
    expect(Object.keys(doc.paths)).toContain("/api/v1/devices/rtsp/test");
    const schemas = doc.components.schemas;
    expect(schemas.RtspSettingsInput.properties.password.writeOnly).toBe(true);
    expect(Object.keys(schemas.RtspSettings.properties)).not.toContain("password");
    expect(schemas.RtspStatus.properties.state.enum).toEqual([
      "off",
      "connecting",
      "connected",
      "paused",
      "error",
    ]);
    expect(schemas.RtspSettingsInput.properties).not.toHaveProperty("url");
  });
});
