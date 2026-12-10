import { afterEach, describe, expect, test } from "bun:test";
import { createServer as createTcpServer } from "node:net";
import tls from "node:tls";
import { createFakeRtsp } from "@wakewright/fake-kiosk/rtsp";
import { makeCertificate, type TestCertificate } from "@wakewright/fake-kiosk/tls";
import {
  normaliseFingerprint,
  probeRtsp,
  RtspError,
  RtspSession,
  type RtspTarget,
} from "../src/kiosk/rtsp-client.ts";

const USER = "wakewright";
const PASSWORD = "camera-secret-42";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});

async function fake(options: { cert?: TestCertificate; audio?: boolean; unitBytes?: number } = {}) {
  const cert = options.cert ?? (await makeCertificate());
  const server = createFakeRtsp({
    tls: cert,
    username: USER,
    password: PASSWORD,
    audio: options.audio,
    unitBytes: options.unitBytes,
  });
  const port = await server.listen();
  cleanup.push(() => server.close());
  const target: RtspTarget = {
    host: "127.0.0.1",
    port,
    username: USER,
    password: PASSWORD,
    tlsFingerprintSha256: cert.fingerprintSha256,
  };
  return { server, cert, target };
}

async function failure(promise: Promise<unknown>): Promise<RtspError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof RtspError) return error;
    throw error;
  }
  throw new Error("expected a failure");
}

async function until(check: () => boolean, ms = 2000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await Bun.sleep(5);
  }
}

async function playing(target: RtspTarget, options = {}) {
  const units: { id: number; rtp: number }[] = [];
  const reports: number[] = [];
  let breaks = 0;
  const session = await RtspSession.connect(target, options, {
    onUnit: (data, rtp) =>
      units.push({ id: new DataView(data.buffer, data.byteOffset).getUint32(0), rtp }),
    onDiscontinuity: () => breaks++,
    onSenderReport: (rtp) => reports.push(rtp),
  });
  cleanup.push(() => session.close());
  await session.setup();
  await session.play();
  return { session, units, reports, breaks: () => breaks };
}

describe("TLS", () => {
  test("a pinned certificate connects; trust says so", async () => {
    const { target } = await fake();
    const probe = await probeRtsp(target);
    expect(probe.trust).toBe("pinned");
    expect(probe.fingerprintSha256).toBe(target.tlsFingerprintSha256 as string);
  });

  test("a wrong pin is refused before any RTSP is sent", async () => {
    const { server, target, cert } = await fake();
    const other = await makeCertificate();
    const error = await failure(
      probeRtsp({ ...target, tlsFingerprintSha256: other.fingerprintSha256 }),
    );
    expect(error.code).toBe("tls_pin_mismatch");
    expect(error.fingerprintSha256).toBe(cert.fingerprintSha256);
    expect(server.requests).toEqual([]);
  });

  test("with no pin, a self-signed certificate is untrusted; its fingerprint is reported for pinning", async () => {
    const { server, target, cert } = await fake();
    const error = await failure(probeRtsp({ ...target, tlsFingerprintSha256: null }));
    expect(error.code).toBe("tls_untrusted");
    expect(error.fingerprintSha256).toBe(cert.fingerprintSha256);
    expect(server.requests).toEqual([]);
  });

  test("with no pin, a certificate from a trusted CA that names the host connects", async () => {
    const ca = await makeCertificate({ commonName: "Home CA", ca: true });
    const leaf = await makeCertificate({ issuer: ca, names: ["127.0.0.1"] });
    const { target } = await fake({ cert: leaf });
    const probe = await probeRtsp({ ...target, tlsFingerprintSha256: null }, { ca: [ca.cert] });
    expect(probe.trust).toBe("ca");
  });

  test("with no pin, a trusted certificate for another host is refused", async () => {
    const ca = await makeCertificate({ commonName: "Home CA", ca: true });
    const leaf = await makeCertificate({ issuer: ca, names: ["kitchen.example"] });
    const { server, target } = await fake({ cert: leaf });
    const error = await failure(
      probeRtsp({ ...target, tlsFingerprintSha256: null }, { ca: [ca.cert] }),
    );
    expect(error.code).toBe("tls_untrusted");
    expect(server.requests).toEqual([]);
  });

  test("an expired certificate from a trusted CA is refused", async () => {
    const ca = await makeCertificate({ commonName: "Home CA", ca: true });
    const leaf = await makeCertificate({ issuer: ca, days: -1 });
    const { target } = await fake({ cert: leaf });
    const error = await failure(
      probeRtsp({ ...target, tlsFingerprintSha256: null }, { ca: [ca.cert] }),
    );
    expect(error.code).toBe("tls_untrusted");
  });

  test("plain rtsp:// (no TLS) fails, and nothing readable is ever sent to it", async () => {
    const received: Buffer[] = [];
    const plain = createTcpServer((socket) => {
      socket.on("data", (b: Buffer) => received.push(b));
      // What a plain RTSP server says to bytes it cannot parse.
      socket.write("RTSP/1.0 400 Bad Request\r\nCSeq: 0\r\n\r\n");
    });
    await new Promise<void>((r) => plain.listen(0, "127.0.0.1", () => r()));
    cleanup.push(() => new Promise<void>((r) => plain.close(() => r())));
    const port = (plain.address() as { port: number }).port;
    const error = await failure(
      probeRtsp(
        { host: "127.0.0.1", port, username: USER, password: PASSWORD, tlsFingerprintSha256: null },
        { timeoutMs: 1000 },
      ),
    );
    expect(["tls_failed", "timeout"]).toContain(error.code);
    const sent = Buffer.concat(received).toString("latin1");
    expect(sent).not.toContain("RTSP");
    expect(sent).not.toContain(USER);
    expect(sent).not.toContain(PASSWORD);
  });

  test("a closed port is unreachable", async () => {
    const { target, server } = await fake();
    await server.close();
    cleanup.length = 0;
    const error = await failure(probeRtsp(target, { timeoutMs: 1000 }));
    expect(error.code).toBe("unreachable");
  });

  test("fingerprints are accepted with or without colons", () => {
    const hex = "ab".repeat(32);
    expect(normaliseFingerprint(hex.toUpperCase().match(/../g)?.join(":") ?? "")).toBe(hex);
    expect(normaliseFingerprint("ab")).toBeNull();
    expect(normaliseFingerprint("zz".repeat(32))).toBeNull();
  });
});

describe("authentication", () => {
  test("refuses to connect without a username and password", async () => {
    const { server, target } = await fake();
    expect((await failure(probeRtsp({ ...target, password: "" }))).code).toBe("auth_failed");
    expect((await failure(probeRtsp({ ...target, username: "" }))).code).toBe("auth_failed");
    expect(server.clients).toBe(0);
    expect(server.requests).toEqual([]);
  });

  test("answers the Digest challenge without qop, and never sends the password", async () => {
    const { server, target } = await fake();
    await probeRtsp(target);
    await until(() => server.requests.some((r) => r.method === "TEARDOWN"));
    const [first, ...rest] = server.requests;
    expect(first).toMatchObject({ method: "DESCRIBE", status: 401, authorization: null });
    expect(rest.map((r) => [r.method, r.status])).toEqual([
      ["DESCRIBE", 200],
      ["SETUP", 200],
      ["TEARDOWN", 200],
    ]);
    for (const r of rest) {
      expect(r.authorization).toStartWith('Digest username="wakewright", realm="Kiosk Satellite"');
      expect(r.authorization).toContain("algorithm=MD5");
      expect(r.authorization).not.toMatch(/qop|cnonce|nc=/);
      expect(r.authorization).not.toContain(PASSWORD);
    }
  });

  test("a wrong password is auth_failed after one retry", async () => {
    const { server, target } = await fake();
    const error = await failure(probeRtsp({ ...target, password: "wrong" }));
    expect(error.code).toBe("auth_failed");
    expect(server.requests.map((r) => [r.method, r.status])).toEqual([
      ["DESCRIBE", 401],
      ["DESCRIBE", 401],
    ]);
  });

  test("a stream that asks for no credentials is refused", async () => {
    const cert = await makeCertificate();
    const open = createFakeRtsp({ tls: cert, username: null, password: "" });
    const port = await open.listen();
    cleanup.push(() => open.close());
    const error = await failure(
      probeRtsp({
        host: "127.0.0.1",
        port,
        username: USER,
        password: PASSWORD,
        tlsFingerprintSha256: cert.fingerprintSha256,
      }),
    );
    expect(error.code).toBe("auth_unsupported");
    expect(open.requests.map((r) => [r.method, r.status, r.authorization])).toEqual([
      ["DESCRIBE", 200, null],
    ]);
    expect(open.requests.some((r) => r.method === "SETUP")).toBe(false);
  });

  test("a server offering only Basic gets no credentials", async () => {
    const cert = await makeCertificate();
    const seen: string[] = [];
    const basic = tls.createServer({ cert: cert.cert, key: cert.key }, (socket) => {
      socket.setEncoding("latin1");
      socket.on("data", (text: string) => {
        seen.push(text);
        const cseq = /CSeq: (\d+)/.exec(text)?.[1] ?? "0";
        socket.write(
          `RTSP/1.0 401 Unauthorized\r\nCSeq: ${cseq}\r\nWWW-Authenticate: Basic realm="cam"\r\nContent-Length: 0\r\n\r\n`,
        );
      });
    });
    await new Promise<void>((r) => basic.listen(0, "127.0.0.1", () => r()));
    cleanup.push(() => new Promise<void>((r) => basic.close(() => r())));
    const port = (basic.address() as { port: number }).port;
    const error = await failure(
      probeRtsp({
        host: "127.0.0.1",
        port,
        username: USER,
        password: PASSWORD,
        tlsFingerprintSha256: cert.fingerprintSha256,
      }),
    );
    expect(error.code).toBe("auth_unsupported");
    expect(seen.join("")).not.toContain("Authorization");
  });
});

describe("the stream", () => {
  test("sets up the audio track only, over TCP channels 0-1", async () => {
    const { server, target } = await fake();
    await playing(target);
    const setups = server.requests.filter((r) => r.method === "SETUP");
    expect(setups).toHaveLength(1);
    expect(setups[0]?.uri).toEndWith("/camera/trackID=1");
    expect(setups[0]?.transport).toBe("RTP/AVP/TCP;unicast;interleaved=0-1");
    expect(server.requests.some((r) => r.uri.includes("trackID=0"))).toBe(false);
    expect(server.playing).toBe(1);
  });

  test("a stream without audio is no_audio", async () => {
    const { target } = await fake({ audio: false });
    expect((await failure(probeRtsp(target))).code).toBe("no_audio");
  });

  test("a camera that cannot start is unavailable", async () => {
    const { server, target } = await fake();
    server.faults.unavailable = true;
    expect((await failure(probeRtsp(target))).code).toBe("unavailable");
  });

  test("delivers access units in order with their RTP timestamps", async () => {
    const { server, target } = await fake();
    const { units } = await playing(target);
    const start = server.timestamp;
    server.sendFrames(20);
    await until(() => units.length === 20);
    expect(units.map((u) => u.id)).toEqual([...Array(20).keys()]);
    expect(units.map((u) => u.rtp)).toEqual(units.map((_, i) => (start + i * 1024) >>> 0));
  });

  test("reassembles access units split across packets", async () => {
    const { server, target } = await fake({ unitBytes: 3000 });
    const { units } = await playing(target);
    server.sendFrames(3);
    await until(() => units.length === 3);
    expect(units.map((u) => u.id)).toEqual([0, 1, 2]);
  });

  test("passes on RTCP sender reports for its own source", async () => {
    const { server, target } = await fake();
    const { reports } = await playing(target);
    server.sendFrames(2);
    server.senderReport(1_765_000_000_000);
    await until(() => reports.length === 1);
    expect(reports[0]).toBe(server.timestamp);
  });

  test("keeps the session alive with GET_PARAMETER while the microphone is silent", async () => {
    const { server, target } = await fake();
    const { session, units } = await playing(target, { keepaliveMs: 40 });
    server.faults.silent = true;
    server.sendFrames(50);
    let ended = false;
    void session.ended.then(() => {
      ended = true;
    });
    await until(() => server.requests.filter((r) => r.method === "GET_PARAMETER").length >= 4);
    expect(units).toHaveLength(0);
    expect(ended).toBe(false);
    const keepalives = server.requests.filter((r) => r.method === "GET_PARAMETER");
    expect(keepalives.every((r) => r.status === 200 && r.authorization !== null)).toBe(true);
  });

  test("an unanswered keepalive ends the session", async () => {
    const { server, target } = await fake();
    const { session } = await playing(target, { keepaliveMs: 30, timeoutMs: 100 });
    server.faults.ignoreKeepalive = true;
    const reason = await session.ended;
    expect(reason?.code).toBe("timeout");
  });

  test("the device dropping the connection ends the session", async () => {
    const { server, target } = await fake();
    const { session } = await playing(target);
    server.dropClients();
    expect((await session.ended)?.code).toBe("closed");
  });

  test("close() tears down and stops delivery at once", async () => {
    const { server, target } = await fake();
    const { session, units } = await playing(target);
    session.close();
    expect(await session.ended).toBeNull();
    server.sendFrames(5);
    await Bun.sleep(50);
    expect(units).toHaveLength(0);
    await until(() => server.clients === 0);
  });
});
