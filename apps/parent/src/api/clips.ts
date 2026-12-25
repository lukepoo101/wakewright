import type { Database } from "bun:sqlite";
import { createRoute, z } from "@hono/zod-openapi";
import type { Context, MiddlewareHandler } from "hono";
import type { BlobStore } from "../blobs.ts";
import { isClipped, nearFullScale, touchedFullScale } from "../clipping-rule.ts";
import {
  type ClipFilter,
  type ClipListRow,
  type ClipRow,
  clipEngines,
  clipNeighbours,
  clipSummary,
  getClipRow,
  listClips,
  possibleRetries,
} from "../db/clips.ts";
import { CONTEXT_REASONS, type ContextRow, contextsOf, getContext } from "../db/contexts.ts";
import { getInstance, JUDGE_KINDS } from "../db/judges.ts";
import type { Judges } from "../judges.ts";
import type { Judging } from "../judging.ts";
import { confidence, dissent } from "../outcome.ts";
import { implicitRetryMiss, type RetryClip } from "../retry.ts";
import { type ApiEnv, errorContent, newApi } from "./common.ts";

// Collected clips: list with filters and paging, one clip with its
// neighbours, its audio and its context recording's (with Range support, for
// seeking) and a summary for the home screen. /api/v1/clips.

const Kind = z.enum(["fired", "near_miss", "pre_wake_miss"]);
const Outcome = z.enum(["yes", "no", "uncertain", "not_enough", "waiting"]);
const Settled = z.enum(["yes", "no", "uncertain", "not_enough"]);
const Mismatch = z.enum(["false_wake", "missed_wake"]);

/**
 * What the judges said, weighted (ADR 0019, src/outcome.ts): each counted
 * judge's latest yes or no times its weight. mismatch is set when the
 * outcome is against the device (it fired but the outcome is no: a likely
 * false wake; a near miss or pre-wake miss the outcome says yes to: a likely
 * missed wake word).
 */
const ClipJudging = z
  .object({
    outcome: Outcome,
    /** While waiting: the outcome from the judges that have answered so far. */
    provisional: Settled.nullable(),
    /** -1 (all no) to +1 (all yes); null when no weight voted. */
    score: z.number().nullable(),
    /** 0 to 1: the share of the voting weight on the side the score leans to. */
    confidence: z.number().nullable(),
    yesWeight: z.number(),
    noWeight: z.number(),
    /** Counted judges that said yes, no, or could not tell. */
    yes: z.number().int(),
    no: z.number().int(),
    abstain: z.number().int(),
    /** A counted judge voted against the outcome. */
    dissent: z.boolean(),
    mismatch: Mismatch.nullable(),
  })
  .openapi("ClipJudging");

const JudgeResult = z
  .object({
    judgeId: z.string(),
    name: z.string(),
    type: z.string(),
    typeName: z.string(),
    /** For a listening judge, `transcript` is the model's own note of what it heard. */
    kind: z.enum(JUDGE_KINDS),
    weight: z.number(),
    /** counted; not_counted (weight 0); off; deleted. */
    status: z.enum(["counted", "not_counted", "off", "deleted"]),
    /** False: judged with earlier settings or an earlier version of its type. */
    current: z.boolean(),
    version: z.string(),
    verdict: z.enum(["yes", "no", "abstain"]),
    score: z.number().nullable(),
    threshold: z.number().nullable(),
    transcript: z.string().nullable(),
    detail: z.string().nullable(),
    durationMs: z.number().int(),
    worker: z.string(),
    judgedAt: z.string(),
  })
  .openapi("ClipJudgeResult");

const PendingJudge = z
  .object({
    judgeId: z.string(),
    name: z.string(),
    typeName: z.string(),
    weight: z.number(),
    /**
     * waiting: not judged yet; rejudging: its settings or version changed;
     * no_model: its type has no model for this wake word; failing: paused
     * after a failure; limited: at its daily limit; no_worker: no worker can
     * run it; not_counted: weight 0.
     */
    reason: z.enum([
      "waiting",
      "rejudging",
      "no_model",
      "failing",
      "limited",
      "no_worker",
      "not_counted",
    ]),
  })
  .openapi("PendingJudge");

const ContextRecording = z
  .object({
    /** saved: there is a recording; not_saved: `reason` says why there is none. */
    status: z.enum(["saved", "not_saved"]),
    reason: z.enum(CONTEXT_REASONS).nullable(),
    /** Always the camera stream's 32 kbit/s AAC, decoded; never the device's own PCM. */
    audioOrigin: z.enum(["device_pcm", "rtsp_aac_32k"]),
    /** Where to fetch it, and its file's SHA-256. */
    audioUrl: z.string().nullable(),
    audioSha256: z.string().nullable(),
    durationMs: z.number().nullable(),
    /** Audio before the clip, and the audio that really follows it (up to 1000). */
    beforeMs: z.number().nullable(),
    afterMs: z.number().nullable(),
    /** The clip's place in the recording, in 16 kHz samples; the end is exclusive. */
    clipStartSample: z.number().int().nullable(),
    clipEndSample: z.number().int().nullable(),
    /** How well the clip matched the stream (0 to 1), and by how much over the next best place. */
    matchCorrelation: z.number().nullable(),
    matchPeakRatio: z.number().nullable(),
  })
  .openapi("ContextRecording");

const Clip = z
  .object({
    id: z.string(),
    deviceId: z.string(),
    deviceName: z.string(),
    deviceRemoved: z.boolean(),
    capturedAt: z.string(),
    ingestedAt: z.string(),
    /**
     * fired, near_miss: saved by the device. pre_wake_miss: carved by the
     * pre-wake slicer from the seconds before a fired clip (ADR 0022).
     */
    kind: Kind,
    /** A pre-wake miss: the fired clip it was found before. */
    parentClipId: z.string().nullable(),
    /** device_pcm: the device's own clip; rtsp_aac_32k: decoded from the camera stream's AAC. */
    audioOrigin: z.enum(["device_pcm", "rtsp_aac_32k"]),
    /**
     * How a pre-wake miss was found: the slicer's version, exact or fuzzy
     * match, what Parakeet heard and how well the fired clip aligned.
     */
    derivation: z
      .object({
        slicerVersion: z.string(),
        match: z.enum(["exact", "fuzzy"]),
        heard: z.string(),
        gainDb: z.number(),
        alignmentCorr: z.number(),
        alignmentPeakRatio: z.number(),
        /** Where the slice starts and the word ends, in ms from the fired wake word. */
        offsetMs: z.number(),
        wordEndMs: z.number(),
      })
      .nullable(),
    wakeWord: z.string(),
    engine: z.string(),
    score: z.number().nullable(),
    threshold: z.number().nullable(),
    peakDb: z.number().nullable(),
    rmsDb: z.number().nullable(),
    /** Samples at full scale, as the device counted them. */
    clippedSamples: z.number().int(),
    /** The longest run of consecutive full-scale samples; null until measured. */
    clippedLongestRun: z.number().int().nullable(),
    /** Whether the clipping is enough to flag: a run of full-scale samples (clipping-rule.ts). */
    clipped: z.boolean(),
    /** At least one sample reached full scale, even isolated ones (clipping-rule.ts). */
    touchedFullScale: z.boolean(),
    /** The peak is within 1 dB of full scale (clipping-rule.ts). */
    nearFullScale: z.boolean(),
    durationMs: z.number().int(),
    /** vsWakeWord: the phonemes it decoded, and their edit distance from the wake word. */
    decoded: z.string().nullable(),
    editDistance: z.number().nullable(),
    /** microWakeWord and openWakeWord: "immediate" or "confirmed". */
    trigger: z.string().nullable(),
    /** The device's stop word fired rather than its wake word. */
    stopWord: z.boolean(),
    /**
     * The device's settings when the clip was recorded: null when they are
     * not known, because Wakewright did not read them close enough to that
     * moment (clip-settings.ts). The clip's own engine, score and threshold
     * are always the device's.
     */
    sensitivity: z
      .object({
        engine: z.string().nullable(),
        wakeWords: z.array(z.string()).nullable(),
        sensitivity: z.string().nullable(),
        fineTune: z.number().nullable(),
      })
      .nullable(),
    /**
     * The collection session it was recorded in (ADR 0020), with the note
     * the user gave of what they would be doing. The note never votes.
     */
    collectionSession: z
      .object({
        id: z.string(),
        note: z.enum(["wake_word", "not_wake_word", "mixed"]).nullable(),
        startedAt: z.string().nullable(),
      })
      .nullable(),
    judging: ClipJudging,
    /**
     * A likely missed wake word, from what happened next (src/retry.ts): a
     * near miss, pre-wake miss or uncertain clip followed 1 to 8 s later, on the same device
     * and wake word, by a fired clip the judges say yes to.
     */
    implicitRetryMiss: z.boolean(),
    /**
     * The context recording: the clip with about 2 s before and up to 1 s
     * after it, cut from the camera stream (ADR 0023). It can hold the start
     * of a command. Null when none was tried for: context recordings were
     * off, the clip is a pre-wake miss, or Wakewright stopped just after
     * storing the clip. Judges never hear it.
     */
    context: ContextRecording.nullable(),
  })
  .openapi("Clip");

// Dates arrive as ISO instants: the browser turns the user's local day
// boundaries into UTC, so the server needs no time zone.
const Filter = z.object({
  device: z.string().optional(),
  kind: Kind.optional(),
  engine: z.string().max(64).optional(),
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
  outcome: Outcome.optional(),
  mismatch: Mismatch.optional(),
  dissent: z.enum(["1"]).optional().openapi({
    description: "1: only clips where a counted judge voted against the outcome.",
  }),
  session: z.string().max(64).optional().openapi({
    description: "any: clips from any collection session; otherwise one session's id.",
  }),
});

const ListQuery = Filter.extend({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

const IdParam = z.object({ id: z.string().openapi({ param: { name: "id", in: "path" } }) });

const routes = {
  list: createRoute({
    method: "get",
    path: "/clips",
    tags: ["clips"],
    summary: "Clips, newest first, filtered and paged",
    request: { query: ListQuery },
    responses: {
      200: {
        description: "A page of clips",
        content: {
          "application/json": {
            schema: z.object({
              clips: z.array(Clip),
              total: z.number().int(),
              page: z.number().int(),
              pageSize: z.number().int(),
            }),
          },
        },
      },
    },
  }),
  summary: createRoute({
    method: "get",
    path: "/clips/summary",
    tags: ["clips"],
    summary: "Totals for the home screen",
    responses: {
      200: {
        description: "Summary",
        content: {
          "application/json": {
            schema: z.object({
              total: z.number().int(),
              last24h: z.object({
                fired: z.number().int(),
                nearMiss: z.number().int(),
                preWakeMiss: z.number().int(),
              }),
              lastClipAt: z.string().nullable(),
            }),
          },
        },
      },
    },
  }),
  engines: createRoute({
    method: "get",
    path: "/clips/engines",
    tags: ["clips"],
    summary: "Every wake word engine among the stored clips, for the engine filter",
    responses: {
      200: {
        description: "Engines",
        content: { "application/json": { schema: z.object({ engines: z.array(z.string()) }) } },
      },
    },
  }),
  get: createRoute({
    method: "get",
    path: "/clips/{id}",
    tags: ["clips"],
    summary: "One clip, with the next newer and older clip under the same filter",
    request: { params: IdParam, query: Filter },
    responses: {
      200: {
        description: "The clip",
        content: {
          "application/json": {
            schema: z.object({
              clip: Clip,
              newerId: z.string().nullable(),
              olderId: z.string().nullable(),
              judges: z.object({ results: z.array(JudgeResult), pending: z.array(PendingJudge) }),
            }),
          },
        },
      },
      404: errorContent("No such clip"),
    },
  }),
  audio: createRoute({
    method: "get",
    path: "/clips/{id}/audio",
    tags: ["clips"],
    summary: "The clip's WAV; honours Range and If-None-Match",
    request: { params: IdParam, query: z.object({ download: z.literal("1").optional() }) },
    responses: {
      200: {
        description: "The whole file",
        content: { "audio/wav": { schema: z.string().openapi({ format: "binary" }) } },
      },
      206: {
        description: "Part of the file",
        content: { "audio/wav": { schema: z.string().openapi({ format: "binary" }) } },
      },
      304: { description: "Not modified" },
      404: errorContent("No such clip"),
      416: { description: "Range not satisfiable" },
    },
  }),
  contextAudio: createRoute({
    method: "get",
    path: "/clips/{id}/context/audio",
    tags: ["clips"],
    summary: "The clip's context recording as a WAV; honours Range and If-None-Match",
    request: { params: IdParam, query: z.object({ download: z.literal("1").optional() }) },
    responses: {
      200: {
        description: "The whole file",
        content: { "audio/wav": { schema: z.string().openapi({ format: "binary" }) } },
      },
      206: {
        description: "Part of the file",
        content: { "audio/wav": { schema: z.string().openapi({ format: "binary" }) } },
      },
      304: { description: "Not modified" },
      404: errorContent("No such clip, or it has no context recording"),
      416: { description: "Range not satisfiable" },
    },
  }),
};

export function clipRoutes(
  deps: { db: Database; blobs: BlobStore; judging: Judging; judges: Judges },
  guard: MiddlewareHandler<ApiEnv>,
) {
  const { db, blobs, judging, judges } = deps;
  const notFound = { error: "not_found", message: "No such clip." } as const;
  const app = newApi();
  for (const path of ["/clips", "/clips/*"]) app.use(path, guard);

  return app
    .openapi(routes.list, (c) => {
      const q = c.req.valid("query");
      const ctx = judging.context();
      const { rows, total } = listClips(
        db,
        toFilter(q),
        { limit: q.pageSize, offset: (q.page - 1) * q.pageSize },
        ctx,
      );
      const retries = possibleRetries(db, rows, ctx);
      const contexts = contextsOf(
        db,
        rows.map((r) => r.id),
      );
      const clips = rows.map((r) => toClip(r, retries, contexts.get(r.id) ?? null));
      return c.json({ clips, total, page: q.page, pageSize: q.pageSize }, 200);
    })
    .openapi(routes.summary, (c) => {
      const since = new Date(Date.now() - 86_400_000).toISOString();
      return c.json(clipSummary(db, since), 200);
    })
    .openapi(routes.engines, (c) => c.json({ engines: clipEngines(db) }, 200))
    .openapi(routes.get, (c) => {
      const judged = judging.forClip(c.req.valid("param").id);
      if (!judged) return c.json(notFound, 404);
      const row = judged.clip;
      const ctx = judging.context();
      const { newer, older } = clipNeighbours(db, row, toFilter(c.req.valid("query")), ctx);
      const retries = possibleRetries(db, [row], ctx);
      const types = new Map(judges.types().map((t) => [t.id, t]));
      const about = (id: string) => {
        const i = getInstance(db, id);
        return {
          name: i?.name ?? id,
          type: i?.type ?? id,
          typeName: (i && types.get(i.type)?.name) ?? i?.type ?? id,
          weight: i?.weight ?? 0,
          instance: i,
        };
      };
      const results = judged.results
        .map((r) => {
          const a = about(r.instance_id);
          const i = a.instance;
          const status: "counted" | "not_counted" | "off" | "deleted" =
            !i || i.deleted_at !== null
              ? "deleted"
              : !i.enabled
                ? "off"
                : i.weight > 0
                  ? "counted"
                  : "not_counted";
          return {
            judgeId: r.instance_id,
            name: a.name,
            type: r.type,
            typeName: a.typeName,
            kind: types.get(r.type)?.kind ?? "wake_word_model",
            weight: a.weight,
            status,
            current:
              i !== null &&
              r.fingerprint === i.fingerprint &&
              r.version === (types.get(r.type)?.version ?? r.version),
            version: r.version,
            verdict: r.verdict,
            score: r.score,
            threshold: r.threshold,
            transcript: r.transcript,
            detail: r.detail,
            durationMs: r.duration_ms,
            worker: r.worker,
            judgedAt: r.judged_at,
          };
        })
        .sort((a, b) => order(a) - order(b) || b.weight - a.weight || a.name.localeCompare(b.name));
      const pending = judged.pending.map((p) => {
        const a = about(p.instance);
        return {
          judgeId: p.instance,
          name: a.name,
          typeName: a.typeName,
          weight: a.weight,
          reason: p.reason,
        };
      });
      return c.json(
        {
          clip: toClip(row, retries, getContext(db, row.id)),
          newerId: newer,
          olderId: older,
          judges: { results, pending },
        },
        200,
      );
    })
    .openapi(routes.audio, async (c) => {
      const row = getClipRow(db, c.req.valid("param").id);
      if (!row) return c.json(notFound, 404);
      const name = c.req.valid("query").download ? fileName(row, "") : null;
      return sendWav(c, row.audio_sha256, name);
    })
    .openapi(routes.contextAudio, async (c) => {
      const row = getClipRow(db, c.req.valid("param").id);
      if (!row) return c.json(notFound, 404);
      const sha256 = getContext(db, row.id)?.audio_sha256;
      if (!sha256) {
        return c.json({ error: "no_context", message: "No context recording." }, 404);
      }
      const name = c.req.valid("query").download ? fileName(row, "-context") : null;
      return sendWav(c, sha256, name);
    });

  function fileName(row: ClipRow, suffix: string): string {
    const stamp = row.captured_at.replace(/[:.]/g, "-");
    const device = db
      .query<{ name: string }, [string]>("SELECT name FROM devices WHERE id = ?")
      .get(row.device_id);
    return `${device?.name ?? "clip"}-${stamp}${suffix}.wav`.replace(/[^\w.-]+/g, "_");
  }

  // One stored WAV; `download` is the file name to save it under, if any.
  async function sendWav(c: Context<ApiEnv>, sha256: string, download: string | null) {
    const file = blobs.file(sha256);
    if (!(await file.exists())) {
      return c.json({ error: "audio_missing", message: "The audio file is missing." }, 404);
    }
    const size = file.size;
    const etag = `"sha256:${sha256}"`;
    const headers: Record<string, string> = {
      "Content-Type": "audio/wav",
      "Accept-Ranges": "bytes",
      ETag: etag,
      // Private: household audio must not sit in shared caches. Immutable:
      // a clip's audio, and its context's, never changes.
      "Cache-Control": "private, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff",
    };
    if (download) headers["Content-Disposition"] = `attachment; filename="${download}"`;
    if (c.req.header("If-None-Match") === etag) return c.body(null, 304, headers);

    const range = parseRange(c.req.header("Range"), size);
    if (range === "unsatisfiable") {
      return c.body(null, 416, { ...headers, "Content-Range": `bytes */${size}` });
    }
    if (range) {
      const [start, end] = range;
      return c.body(await file.slice(start, end + 1).arrayBuffer(), 206, {
        ...headers,
        "Content-Range": `bytes ${start}-${end}/${size}`,
        "Content-Length": String(end - start + 1),
      });
    }
    return c.body(await file.arrayBuffer(), 200, {
      ...headers,
      "Content-Length": String(size),
    });
  }
}

function toFilter(q: z.infer<typeof Filter>): ClipFilter {
  return {
    deviceId: q.device,
    reason: q.kind,
    engine: q.engine,
    from: iso(q.from),
    to: iso(q.to),
    outcome: q.outcome,
    mismatch: q.mismatch,
    dissent: q.dissent === "1",
    session: q.session,
  };
}

// Counted judges first, then those not counted, off, and deleted.
function order(r: { status: "counted" | "not_counted" | "off" | "deleted" }): number {
  return ["counted", "not_counted", "off", "deleted"].indexOf(r.status);
}

// Stored times are UTC with a Z; normalise offsets so text comparison holds.
function iso(value: string | undefined): string | undefined {
  return value === undefined ? undefined : new Date(value).toISOString();
}

/**
 * One `bytes=` range as [start, end] (inclusive), null to send the whole
 * file (no header, or a form we do not serve, such as several ranges), or
 * "unsatisfiable".
 */
export function parseRange(
  header: string | undefined,
  size: number,
): [number, number] | null | "unsatisfiable" {
  const match = header?.match(/^bytes=(\d*)-(\d*)$/);
  if (!match) return null;
  const [, first, last] = match;
  if (!first && !last) return null;
  let start: number;
  let end: number;
  if (!first) {
    const suffix = Number(last);
    if (suffix === 0) return "unsatisfiable";
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(first);
    end = last ? Math.min(Number(last), size - 1) : size - 1;
  }
  if (start >= size || start > end) return "unsatisfiable";
  return [start, end];
}

function derivation(json: string | null): z.infer<typeof Clip>["derivation"] {
  if (json === null) return null;
  const d = JSON.parse(json) as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === "number" ? v : 0);
  return {
    slicerVersion: String(d.slicerVersion ?? ""),
    match: d.match === "fuzzy" ? "fuzzy" : "exact",
    heard: String(d.heard ?? ""),
    gainDb: num(d.gainDb),
    alignmentCorr: num(d.alignmentCorr),
    alignmentPeakRatio: num(d.alignmentPeakRatio),
    offsetMs: num(d.offsetMs),
    wordEndMs: num(d.wordEndMs),
  };
}

function contextBody(c: ContextRow): z.infer<typeof ContextRecording> {
  const ms = (samples: number | null) => (samples === null ? null : samples / 16);
  const { clip_start_sample: start, clip_end_sample: end, total_samples: total } = c;
  return {
    status: c.audio_sha256 === null ? "not_saved" : "saved",
    reason: c.reason,
    audioOrigin: c.audio_origin,
    audioUrl:
      c.audio_sha256 === null
        ? null
        : `/api/v1/clips/${encodeURIComponent(c.clip_id)}/context/audio`,
    audioSha256: c.audio_sha256,
    durationMs: ms(total),
    beforeMs: ms(start),
    afterMs: total === null || end === null ? null : ms(total - end),
    clipStartSample: start,
    clipEndSample: end,
    matchCorrelation: c.match_correlation,
    matchPeakRatio: c.match_peak_ratio,
  };
}

function retryClip(row: ClipListRow): RetryClip {
  return {
    id: row.id,
    deviceId: row.device_id,
    wakeWord: row.wake_word,
    capturedAt: row.captured_at,
    kind: row.capture_reason,
    outcome: row.outcome,
  };
}

/** `retries`: possibleRetries() for the rows being sent. */
function toClip(
  row: ClipListRow,
  retries: readonly RetryClip[],
  context: ContextRow | null,
): z.infer<typeof Clip> {
  const meta = JSON.parse(row.source_meta_json) as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === "string" ? v : null);
  const num = (v: unknown) => (typeof v === "number" ? v : null);
  return {
    id: row.id,
    deviceId: row.device_id,
    deviceName: row.device_name,
    deviceRemoved: row.device_removed === 1,
    collectionSession: row.collection_session_id
      ? {
          id: row.collection_session_id,
          note: row.session_note,
          startedAt: row.session_started_at,
        }
      : null,
    capturedAt: row.captured_at,
    ingestedAt: row.ingested_at,
    kind: row.capture_reason,
    parentClipId: row.parent_clip_id,
    audioOrigin: row.audio_origin,
    derivation: derivation(row.derivation_json),
    wakeWord: row.wake_word,
    engine: row.engine,
    score: row.score,
    threshold: row.threshold,
    peakDb: row.peak_db,
    rmsDb: row.rms_db,
    clippedSamples: row.clipped_samples,
    clippedLongestRun: row.clipped_longest_run,
    clipped: isClipped(row.clipped_longest_run),
    touchedFullScale: touchedFullScale(row.clipped_samples),
    nearFullScale: nearFullScale(row.peak_db),
    durationMs: row.duration_ms,
    decoded: text(meta.decoded),
    editDistance: num(meta.editDistance),
    trigger: text(meta.trigger),
    stopWord: meta.stop === true,
    sensitivity: row.sensitivity_json ? JSON.parse(row.sensitivity_json) : null,
    judging: {
      outcome: row.outcome,
      provisional: row.provisional,
      score: row.judge_score,
      confidence: confidence({ yesWeight: row.yes_weight, noWeight: row.no_weight }),
      yesWeight: row.yes_weight,
      noWeight: row.no_weight,
      yes: row.votes_yes,
      no: row.votes_no,
      abstain: row.votes_abstain,
      dissent: dissent({
        outcome: row.outcome,
        provisional: row.provisional,
        yes: row.votes_yes,
        no: row.votes_no,
      }),
      mismatch: row.mismatch,
    },
    implicitRetryMiss: implicitRetryMiss(retryClip(row), retries),
    context: context && contextBody(context),
  };
}
