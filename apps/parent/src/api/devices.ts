import type { Database } from "bun:sqlite";
import { createRoute, z } from "@hono/zod-openapi";
import type { MiddlewareHandler } from "hono";
import { endPause, openPause, startPause } from "../db/collection.ts";
import {
  type DeviceRow,
  type DeviceWithCounts,
  deviceNameTaken,
  getDevice,
  listDevices,
} from "../db/devices.ts";
import { type Devices, describeError, type RtspSettingsInput } from "../devices.ts";
import type { Collector } from "../ingest.ts";
import { openSessionFor } from "../db/sessions.ts";
import { resetRestoring } from "../db/stream-resets.ts";
import { normaliseFingerprint, RtspError } from "../kiosk/rtsp-client.ts";
import {
  hostOf,
  RTSP_DEFAULT_PORT,
  RTSP_DEFAULT_PRE_ROLL_SECONDS,
  type RtspManager,
} from "../kiosk/rtsp-manager.ts";
import { KioskConfig, kioskSource } from "../kiosk/source.ts";
import type { CollectionSessions } from "../sessions.ts";
import type { ReportedState } from "../source.ts";
import type { StreamResets } from "../stream-resets.ts";
import { type ApiEnv, errorContent, newApi } from "./common.ts";

// Devices (add, edit, remove, test, status) and the collection pause:
// /api/v1/devices and /api/v1/collection. Device passwords go in and are
// never sent back; nor are the pre-wake ring's RTSP passwords (ADR 0022).

const Reported = z
  .object({
    name: z.string().nullable(),
    appVersion: z.string().nullable(),
    diagnosticsEnabled: z.boolean().nullable(),
    engine: z.string().nullable(),
    wakeWords: z.array(z.string()).nullable(),
    sensitivity: z.string().nullable(),
    fineTune: z.number().nullable(),
    leader: z.boolean().nullable(),
    follows: z.string().nullable(),
  })
  .openapi("ReportedState");

const ProblemBody = z.object({ code: z.string(), message: z.string() }).openapi("Problem");

const RtspSettings = z
  .object({
    enabled: z.boolean(),
    port: z.number().int(),
    username: z.string(),
    /** A password is stored; it is never returned. */
    passwordSet: z.boolean(),
    preRollSeconds: z.number().int(),
    tlsFingerprintSha256: z.string().nullable(),
    /** Stores the seconds around each new clip, from the ring (ADR 0023). */
    contextRecordings: z.boolean(),
    /** Switches the stream off and on when it is stuck unavailable (ADR 0024). */
    autoReset: z.boolean(),
  })
  .openapi("RtspSettings");

const RtspStatus = z
  .object({
    state: z.enum(["off", "connecting", "connected", "paused", "error"]),
    bufferedSeconds: z.number(),
    lastError: ProblemBody.nullable(),
    connectedSince: z.string().nullable(),
  })
  .openapi("RtspStatus");

const StreamReset = z
  .object({
    /** restoring: streaming may be off, being turned on; watching: on, waiting for the stream. */
    state: z.enum(["restoring", "watching", "done"]),
    startedAt: z.string(),
    /** Failed tries to turn streaming on again. */
    attempts: z.number().int(),
    lastError: z.string().nullable(),
    outcome: z.enum(["worked", "not_helped", "not_switched", "unknown"]).nullable(),
    nextAllowedAt: z.string(),
  })
  .openapi("StreamReset");

const Device = z
  .object({
    id: z.string(),
    name: z.string(),
    source: z.string(),
    baseUrl: z.string(),
    createdAt: z.string(),
    status: z.object({
      /** waiting: not polled yet; ok: the last poll worked; failing: it did not. */
      health: z.enum(["waiting", "ok", "failing"]),
      lastPollAt: z.string().nullable(),
      lastSuccessAt: z.string().nullable(),
      error: ProblemBody.nullable(),
      failures: z.number().int(),
      gaps: z.number().int(),
      lastGapAt: z.string().nullable(),
    }),
    reported: Reported.nullable(),
    reportedAt: z.string().nullable(),
    clips: z.number().int(),
    lastClipAt: z.string().nullable(),
    /** Its collection session that is not finished yet (ADR 0020). */
    collectionSession: z
      .object({
        id: z.string(),
        state: z.enum(["starting", "running", "restoring", "needs_attention"]),
        endsAt: z.string().nullable(),
      })
      .nullable(),
    /** The pre-wake ring's settings (ADR 0022); null when never set. */
    rtsp: RtspSettings.nullable(),
    rtspStatus: RtspStatus,
    /** The latest automatic reset of its camera stream (ADR 0024). */
    streamReset: StreamReset.nullable(),
  })
  .openapi("Device");

const Name = z.string().trim().min(1, "Give the device a name.").max(64);
const Password = z.string().min(1, "Enter the device's admin password.").max(256);
const BaseUrl = KioskConfig.shape.baseUrl;

const RtspPort = z.number().int().min(1).max(65535);
// The username goes into a quoted Digest header field.
const RtspUsername = z
  .string()
  .trim()
  .max(128)
  .regex(
    /^[^"\\\p{Cc}]*$/u,
    "The username cannot contain quotes, backslashes or control characters.",
  );
const RtspPassword = z
  .string()
  .min(1, "Enter the RTSP password.")
  .max(256)
  .openapi({ writeOnly: true });
const Fingerprint = z.string().transform((value, ctx) => {
  const hex = normaliseFingerprint(value);
  if (hex === null) {
    ctx.addIssue({ code: "custom", message: "A SHA-256 fingerprint is 64 hexadecimal digits." });
    return z.NEVER;
  }
  return hex;
});

const RtspInput = z
  .object({
    enabled: z.boolean(),
    port: RtspPort.default(RTSP_DEFAULT_PORT),
    username: RtspUsername.default(""),
    /** Leave out to keep the stored password. Never returned. */
    password: RtspPassword.optional(),
    preRollSeconds: z.number().int().min(10).max(60).default(RTSP_DEFAULT_PRE_ROLL_SECONDS),
    /** The pinned SHA-256 of the device's certificate; null to require a trusted CA. */
    tlsFingerprintSha256: Fingerprint.nullable().default(null),
    /**
     * Store about 2 s before and 1 s after each new clip, from the ring
     * (ADR 0023): this saves the start of commands and anyone speaking.
     * Leave out to keep the setting; turning the ring off, or a new
     * address or port, turns it off.
     */
    contextRecordings: z.boolean().optional(),
    /**
     * Switch the tablet's camera stream off and on, at most once an hour,
     * when it has been unavailable for 5 minutes (ADR 0024). Leave out to
     * keep the setting; turned off as contextRecordings is.
     */
    autoReset: z.boolean().optional(),
  })
  .refine((r) => !r.enabled || r.username.length > 0, {
    message: "Enter the RTSP username.",
    path: ["username"],
  })
  .openapi("RtspSettingsInput");

const NewDevice = z
  .object({
    name: Name,
    baseUrl: BaseUrl,
    password: Password,
    /** Save even if the device cannot be reached now. A wrong password is never saved. */
    skipTest: z.boolean().optional(),
    rtsp: RtspInput.optional(),
  })
  .openapi("NewDevice");

const DeviceChange = z
  .object({
    name: Name.optional(),
    baseUrl: BaseUrl.optional(),
    /** Leave out to keep the stored password. */
    password: Password.optional(),
    skipTest: z.boolean().optional(),
    /** Leave out to keep the settings; null forgets them and the RTSP password. */
    rtsp: RtspInput.nullable().optional(),
  })
  .openapi("DeviceChange");

const TestRequest = z
  .object({
    baseUrl: BaseUrl,
    password: Password.optional(),
    /** With no password: test with this device's stored password. */
    deviceId: z.string().optional(),
  })
  .openapi("TestRequest");

const TestResult = z
  .discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), reported: Reported, clips: z.number().int() }),
    z.object({ ok: z.literal(false), error: ProblemBody }),
  ])
  .openapi("TestResult");

const RtspTestRequest = z
  .object({
    baseUrl: BaseUrl,
    port: RtspPort.default(RTSP_DEFAULT_PORT),
    username: RtspUsername.pipe(z.string().min(1, "Enter the RTSP username.")),
    password: RtspPassword.optional(),
    /** With no password: this device's stored RTSP password, at its stored address only. */
    deviceId: z.string().optional(),
    tlsFingerprintSha256: Fingerprint.nullable().default(null),
  })
  .openapi("RtspTestRequest");

const RtspTestResult = z
  .discriminatedUnion("ok", [
    z.object({
      ok: z.literal(true),
      fingerprintSha256: z.string(),
      /** ca: a trusted certificate authority vouched for it; pinned: it matched the pin. */
      trust: z.enum(["ca", "pinned"]),
      audio: z.object({
        codec: z.string(),
        sampleRate: z.number().int(),
        channels: z.number().int(),
        config: z.string(),
      }),
    }),
    z.object({
      ok: z.literal(false),
      error: ProblemBody,
      /** The certificate the device presented, to compare and pin; null before TLS. */
      fingerprintSha256: z.string().nullable(),
    }),
  ])
  .openapi("RtspTestResult");

const Collection = z
  .object({
    paused: z.boolean(),
    pausedSince: z.string().nullable(),
    intervalSeconds: z.number(),
  })
  .openapi("Collection");

const IdParam = z.object({ id: z.string().openapi({ param: { name: "id", in: "path" } }) });

const json = <T extends z.ZodType>(schema: T, description: string) => ({
  description,
  content: { "application/json": { schema } },
});
const body = <T extends z.ZodType>(schema: T) => ({
  body: { required: true, content: { "application/json": { schema } } },
});

const routes = {
  list: createRoute({
    method: "get",
    path: "/devices",
    tags: ["devices"],
    summary: "Devices and their collection status",
    responses: { 200: json(z.object({ devices: z.array(Device) }), "Devices") },
  }),
  create: createRoute({
    method: "post",
    path: "/devices",
    tags: ["devices"],
    summary: "Add a device; tests the connection first unless skipTest",
    request: body(NewDevice),
    responses: {
      201: json(Device, "Added"),
      409: errorContent("A device has this name"),
      422: errorContent("The connection test failed; nothing was saved"),
    },
  }),
  update: createRoute({
    method: "patch",
    path: "/devices/{id}",
    tags: ["devices"],
    summary: "Edit a device; a new address or password is tested first unless skipTest",
    request: { params: IdParam, ...body(DeviceChange) },
    responses: {
      200: json(Device, "Saved"),
      404: errorContent("No such device"),
      409: errorContent("A device has this name, or its address cannot change now"),
      422: errorContent("The connection test failed; nothing was saved"),
    },
  }),
  remove: createRoute({
    method: "delete",
    path: "/devices/{id}",
    tags: ["devices"],
    summary: "Stop collecting from a device and forget its password; its clips stay",
    request: { params: IdParam },
    responses: {
      204: { description: "Removed" },
      404: errorContent("No such device"),
      409: errorContent("A collection session or stream reset has not put its settings back yet"),
    },
  }),
  test: createRoute({
    method: "post",
    path: "/devices/test",
    tags: ["devices"],
    summary: "Log in to a device and read its state, without saving anything",
    request: body(TestRequest),
    responses: { 200: json(TestResult, "The outcome"), 404: errorContent("No such device") },
  }),
  rtspTest: createRoute({
    method: "post",
    path: "/devices/rtsp/test",
    tags: ["devices"],
    summary:
      "Test pre-wake ring settings over RTSPS (TLS, Digest, audio track) without saving; reports the certificate's SHA-256",
    request: body(RtspTestRequest),
    responses: {
      200: json(RtspTestResult, "The outcome"),
      404: errorContent("No such device"),
      422: errorContent("No password given, and none stored for this address"),
    },
  }),
  poll: createRoute({
    method: "post",
    path: "/devices/{id}/poll",
    tags: ["devices"],
    summary: "Poll a device now",
    request: { params: IdParam },
    responses: { 200: json(Device, "Polled"), 404: errorContent("No such device") },
  }),
  getCollection: createRoute({
    method: "get",
    path: "/collection",
    tags: ["collection"],
    summary: "Whether collection is paused",
    responses: { 200: json(Collection, "Collection state") },
  }),
  setCollection: createRoute({
    method: "put",
    path: "/collection",
    tags: ["collection"],
    summary: "Pause or resume collection. Clips captured while paused are never stored",
    request: body(z.object({ paused: z.boolean() })),
    responses: { 200: json(Collection, "Collection state") },
  }),
};

export interface DeviceRoutesDeps {
  db: Database;
  devices: Devices;
  rtsp: RtspManager;
  collector: Collector;
  sessions: CollectionSessions;
  streamResets: StreamResets;
  intervalMs: number;
}

export function deviceRoutes(deps: DeviceRoutesDeps, guard: MiddlewareHandler<ApiEnv>) {
  const { db, devices, collector, sessions, rtsp } = deps;
  const toDevice = (d: DeviceWithCounts) => deviceBody(db, d, rtsp, deps.streamResets);
  const rtspPasswordMissing = {
    error: "rtsp_password_required",
    message: "Enter the RTSP password to turn on the pre-wake buffer.",
  } as const;
  const inSession = (name: string, what: string) => ({
    error: "collection_session",
    message: `${name} has a collection session that has not put its settings back yet. ${what}`,
  });
  const inReset = (name: string) => ({
    error: "stream_reset",
    message: `Wakewright is turning ${name}'s camera streaming back on. Try again once it has.`,
  });
  const notFound = { error: "not_found", message: "No such device." } as const;
  const nameTaken = (name: string) => ({
    error: "name_taken",
    message: `A device is already called "${name}".`,
  });

  // Tests a connection; returns an error body when it fails and must stop the save.
  async function mustConnect(baseUrl: string, password: string, skipTest: boolean | undefined) {
    try {
      await devices.test(kioskSource.id, { baseUrl }, password);
      return null;
    } catch (error) {
      const problem = describeError(error);
      const offline = problem.code === "unreachable" || problem.code === "timeout";
      if (skipTest && offline) return null;
      return { error: problem.code, message: problem.message };
    }
  }

  const collection = () => {
    const pause = openPause(db);
    return {
      paused: pause !== null,
      pausedSince: pause?.started_at ?? null,
      intervalSeconds: deps.intervalMs / 1000,
    };
  };

  // The guard is attached to this area's own paths: a bare use() would be
  // mounted as /api/v1/* and cover the sign-in routes too.
  const app = newApi();
  for (const path of ["/devices", "/devices/*", "/collection"]) app.use(path, guard);
  return app
    .openapi(routes.list, (c) => c.json({ devices: listDevices(db).map(toDevice) }, 200))
    .openapi(routes.create, async (c) => {
      const input = c.req.valid("json");
      if (deviceNameTaken(db, input.name)) return c.json(nameTaken(input.name), 409);
      if (input.rtsp?.enabled && input.rtsp.password === undefined) {
        return c.json(rtspPasswordMissing, 422);
      }
      const failed = await mustConnect(input.baseUrl, input.password, input.skipTest);
      if (failed) return c.json(failed, 422);
      const id = await devices.create({
        name: input.name,
        source: kioskSource.id,
        config: { baseUrl: input.baseUrl },
        password: input.password,
      });
      if (input.rtsp) await devices.setRtsp(getDevice(db, id) as DeviceRow, input.rtsp);
      collector.wake(id);
      rtsp.sync(id);
      return c.json(toDevice(getDevice(db, id) as DeviceWithCounts), 201);
    })
    .openapi(routes.update, async (c) => {
      const device = getDevice(db, c.req.valid("param").id);
      if (!device) return c.json(notFound, 404);
      const input = c.req.valid("json");
      const name = input.name ?? device.name;
      if (deviceNameTaken(db, name, device.id)) return c.json(nameTaken(name), 409);
      const baseUrl = input.baseUrl ?? baseUrlOf(device);
      // A session or a stream reset still has settings to put back at the old address.
      const moveBlocked = () => {
        if (baseUrl === baseUrlOf(device)) return null;
        if (openSessionFor(db, device.id)) {
          return inSession(device.name, "Change its address once the session has ended.");
        }
        return resetRestoring(db, device.id) ? inReset(device.name) : null;
      };
      const blocked = moveBlocked();
      if (blocked) return c.json(blocked, 409);
      const ring: RtspSettingsInput | null | undefined = input.rtsp;
      // A stored RTSP password goes only to the host and port it was saved
      // for: a new host or port needs it entered again.
      const hostChanged = hostOf({ config_json: JSON.stringify({ baseUrl }) }) !== hostOf(device);
      const portChanged = ring?.port !== undefined && ring.port !== device.rtsp_port;
      const storedUsable = device.rtsp_secret_id !== null && !hostChanged && !portChanged;
      if (ring?.enabled && ring.password === undefined && !storedUsable) {
        return c.json(rtspPasswordMissing, 422);
      }
      if (input.password !== undefined || baseUrl !== baseUrlOf(device)) {
        const password = input.password ?? (await devices.password(device).catch(() => ""));
        const failed = await mustConnect(baseUrl, password, input.skipTest);
        if (failed) return c.json(failed, 422);
      }
      // Asked again at the moment of saving: either may have begun during the test.
      const change = { name, config: { baseUrl }, password: input.password };
      if (!(await devices.update(device, change, () => moveBlocked() !== null))) {
        return c.json(moveBlocked() ?? inReset(device.name), 409);
      }
      if (ring !== undefined) await devices.setRtsp(device, ring);
      // Turned off (or left out) across a new host or port: the stored
      // password and pin belonged to the old one, so they are forgotten
      // rather than kept for a later turn-on or test at the new one. A
      // password given in this request is for the new one and stays.
      if ((hostChanged || portChanged) && !ring?.enabled && ring?.password === undefined) {
        devices.forgetRtspCredentials(device);
      }
      collector.wake(device.id);
      deps.streamResets.wake(device.id);
      rtsp.sync(device.id);
      return c.json(toDevice(getDevice(db, device.id) as DeviceWithCounts), 200);
    })
    .openapi(routes.remove, (c) => {
      const device = getDevice(db, c.req.valid("param").id);
      if (!device) return c.json(notFound, 404);
      // Removing forgets the password, and with it any way to put the
      // session's settings back.
      if (openSessionFor(db, device.id)) {
        return c.json(inSession(device.name, "Remove it once the session has ended."), 409);
      }
      if (resetRestoring(db, device.id)) return c.json(inReset(device.name), 409);
      devices.remove(device);
      rtsp.sync(device.id);
      return c.body(null, 204);
    })
    .openapi(routes.test, async (c) => {
      const input = c.req.valid("json");
      let password = input.password;
      if (password === undefined) {
        const device = input.deviceId ? getDevice(db, input.deviceId) : null;
        if (!device) return c.json(notFound, 404);
        try {
          password = await devices.password(device);
        } catch (error) {
          return c.json({ ok: false as const, error: describeError(error) }, 200);
        }
      }
      try {
        const report = await devices.test(kioskSource.id, { baseUrl: input.baseUrl }, password);
        return c.json({ ok: true as const, reported: report.state, clips: report.clips }, 200);
      } catch (error) {
        return c.json({ ok: false as const, error: describeError(error) }, 200);
      }
    })
    .openapi(routes.rtspTest, async (c) => {
      const input = c.req.valid("json");
      let password = input.password;
      if (password === undefined) {
        const device = input.deviceId ? getDevice(db, input.deviceId) : null;
        if (!device) return c.json(notFound, 404);
        // A stored password goes only to the address and port it was saved for.
        if (
          !device.rtsp_secret_id ||
          baseUrlOf(device) !== input.baseUrl ||
          device.rtsp_port === null ||
          device.rtsp_port !== input.port
        ) {
          return c.json(
            {
              error: "rtsp_password_required",
              message: "Enter the RTSP password to test these settings.",
            },
            422,
          );
        }
        try {
          password = await devices.rtspPassword(device);
        } catch (error) {
          return c.json(
            { ok: false as const, error: describeError(error), fingerprintSha256: null },
            200,
          );
        }
      }
      try {
        const probe = await rtsp.probe({
          host: hostOf({ config_json: JSON.stringify({ baseUrl: input.baseUrl }) }),
          port: input.port,
          username: input.username,
          password,
          tlsFingerprintSha256: input.tlsFingerprintSha256,
        });
        return c.json({ ok: true as const, ...probe }, 200);
      } catch (error) {
        const problem =
          error instanceof RtspError
            ? { code: error.code, message: error.message }
            : describeError(error);
        const fingerprintSha256 = error instanceof RtspError ? error.fingerprintSha256 : null;
        return c.json({ ok: false as const, error: problem, fingerprintSha256 }, 200);
      }
    })
    .openapi(routes.poll, async (c) => {
      const id = c.req.valid("param").id;
      if (!getDevice(db, id)) return c.json(notFound, 404);
      await collector.pollDevice(id);
      return c.json(toDevice(getDevice(db, id) as DeviceWithCounts), 200);
    })
    .openapi(routes.getCollection, (c) => c.json(collection(), 200))
    .openapi(routes.setCollection, (c) => {
      const at = new Date().toISOString();
      if (c.req.valid("json").paused) {
        startPause(db, { id: Bun.randomUUIDv7(), at, userId: c.var.user?.id ?? null });
        // A session collects nothing while paused: end it and put its settings back.
        sessions.endAllForPause();
        // The pre-wake rings close and are zeroed at once.
        rtsp.sync();
      } else if (openPause(db)) {
        endPause(db, at);
        collector.wake();
        rtsp.sync();
      }
      return c.json(collection(), 200);
    });
}

function baseUrlOf(device: DeviceRow): string {
  return (JSON.parse(device.config_json) as { baseUrl: string }).baseUrl;
}

function rtspBody(d: DeviceRow): z.infer<typeof RtspSettings> | null {
  if (d.rtsp_username === null) return null;
  return {
    enabled: d.rtsp_enabled === 1,
    port: d.rtsp_port ?? RTSP_DEFAULT_PORT,
    username: d.rtsp_username,
    passwordSet: d.rtsp_secret_id !== null,
    preRollSeconds: d.rtsp_pre_roll_seconds ?? RTSP_DEFAULT_PRE_ROLL_SECONDS,
    tlsFingerprintSha256: d.rtsp_tls_sha256,
    contextRecordings: d.rtsp_context === 1,
    autoReset: d.rtsp_auto_reset === 1,
  };
}

function streamResetBody(resets: StreamResets, id: string): z.infer<typeof StreamReset> | null {
  const latest = resets.latest(id);
  if (!latest) return null;
  const { reset, nextAllowedAt } = latest;
  return {
    state: reset.state,
    startedAt: reset.started_at,
    attempts: reset.on_attempts,
    lastError: reset.last_error,
    outcome: reset.outcome,
    nextAllowedAt,
  };
}

function deviceBody(
  db: Database,
  d: DeviceWithCounts,
  rtsp: RtspManager,
  resets: StreamResets,
): z.infer<typeof Device> {
  const session = openSessionFor(db, d.id);
  return {
    id: d.id,
    name: d.name,
    source: d.source,
    baseUrl: baseUrlOf(d),
    createdAt: d.created_at,
    status: {
      health: d.last_error_code ? "failing" : d.last_success_at ? "ok" : "waiting",
      lastPollAt: d.last_poll_at,
      lastSuccessAt: d.last_success_at,
      error: d.last_error_code ? { code: d.last_error_code, message: d.last_error ?? "" } : null,
      failures: d.failures,
      gaps: d.gaps,
      lastGapAt: d.last_gap_at,
    },
    reported: d.reported_json ? (JSON.parse(d.reported_json) as ReportedState) : null,
    reportedAt: d.reported_at,
    clips: d.clips,
    lastClipAt: d.last_clip_at,
    collectionSession:
      session && session.state !== "ended"
        ? { id: session.id, state: session.state, endsAt: session.ends_at }
        : null,
    rtsp: rtspBody(d),
    rtspStatus: rtsp.status(d),
    streamReset: streamResetBody(resets, d.id),
  };
}
