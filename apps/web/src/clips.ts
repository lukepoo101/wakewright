import { keepPreviousData, useQuery } from "@tanstack/react-query";
import type { InferResponseType } from "hono/client";
import { call, v1 } from "./api.ts";
import { JUDGES_FILTERS, type JudgesFilter, judgesQuery } from "./judging.ts";

// Clip queries, and the filter kept in the URL's search parameters so a
// filtered list can be bookmarked and survives a reload.

export type Clip = InferResponseType<(typeof v1.clips)[":id"]["$get"], 200>["clip"];

/** Search parameters of the Clips and Clip screens. Dates are local YYYY-MM-DD. */
export interface ClipSearch {
  device?: string;
  kind?: Clip["kind"];
  engine?: string;
  from?: string;
  to?: string;
  /** What the judges said: an outcome, a disagreement with the device, or dissent. */
  judges?: JudgesFilter;
  /** "any": from any collection session; otherwise one session's id. */
  session?: string;
  page?: number;
}

/** Keeps the parameters that are valid and drops the rest. */
export function parseClipSearch(raw: Record<string, unknown>): ClipSearch {
  const date = (v: unknown) =>
    typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : undefined;
  const page = Number(raw.page);
  return {
    device: typeof raw.device === "string" && raw.device ? raw.device : undefined,
    kind:
      raw.kind === "fired" || raw.kind === "near_miss" || raw.kind === "pre_wake_miss"
        ? raw.kind
        : undefined,
    engine: typeof raw.engine === "string" && raw.engine ? raw.engine : undefined,
    from: date(raw.from),
    to: date(raw.to),
    judges: JUDGES_FILTERS.find((f) => f.value === raw.judges)?.value,
    session: typeof raw.session === "string" && raw.session ? raw.session : undefined,
    page: Number.isInteger(page) && page > 1 ? page : undefined,
  };
}

export const PAGE_SIZE = 25;

/** The API's filter: local days become UTC instants (`to` is inclusive). */
export function apiFilter(search: ClipSearch) {
  const day = (d: string, plusDays = 0) => {
    const date = new Date(`${d}T00:00:00`);
    date.setDate(date.getDate() + plusDays);
    return date.toISOString();
  };
  return {
    ...(search.device ? { device: search.device } : {}),
    ...(search.kind ? { kind: search.kind } : {}),
    ...(search.engine ? { engine: search.engine } : {}),
    ...(search.from ? { from: day(search.from) } : {}),
    ...(search.to ? { to: day(search.to, 1) } : {}),
    ...(search.judges ? judgesQuery(search.judges) : {}),
    ...(search.session ? { session: search.session } : {}),
  };
}

export function useClips(search: ClipSearch, pageSize = PAGE_SIZE) {
  return useQuery({
    queryKey: ["clips", search, pageSize],
    queryFn: () =>
      call(
        v1.clips.$get({
          query: {
            ...apiFilter(search),
            page: String(search.page ?? 1),
            pageSize: String(pageSize),
          },
        }),
      ),
    placeholderData: keepPreviousData,
    refetchInterval: 15_000,
  });
}

export function useClip(id: string, search: ClipSearch) {
  return useQuery({
    queryKey: ["clip", id, search],
    queryFn: () => call(v1.clips[":id"].$get({ param: { id }, query: apiFilter(search) })),
  });
}

export function useClipSummary() {
  return useQuery({
    queryKey: ["clips", "summary"],
    queryFn: () => call(v1.clips.summary.$get()),
    refetchInterval: 15_000,
  });
}

/** Every engine among the stored clips, for the engine filter. */
export function useClipEngines() {
  return useQuery({
    queryKey: ["clips", "engines"],
    queryFn: () => call(v1.clips.engines.$get()),
    refetchInterval: 60_000,
  });
}

export function audioUrl(id: string, download = false): string {
  return `/api/v1/clips/${encodeURIComponent(id)}/audio${download ? "?download=1" : ""}`;
}

export function contextAudioUrl(id: string, download = false): string {
  return `/api/v1/clips/${encodeURIComponent(id)}/context/audio${download ? "?download=1" : ""}`;
}

/** Why a clip has no context recording, in words. */
export function contextReason(reason: NonNullable<Clip["context"]>["reason"]): string {
  switch (reason) {
    case "stream_down":
      return "The tablet's camera stream was not connected at the time.";
    case "gap":
      return "The stream's audio was broken around this clip, or had only just begun.";
    case "too_old":
      return "The clip was collected too long after it was recorded.";
    case "match_failed":
      return "The clip could not be matched to the stream's audio with certainty.";
    case "decode_failed":
      return "The stream's audio could not be decoded.";
    case "clip_unreadable":
      return "The clip's own audio could not be read.";
    case "paused":
      return "Collection was paused around this clip.";
    default:
      return "It could not be stored. The server log says why.";
  }
}

export function kindLabel(kind: Clip["kind"]): string {
  return { fired: "Wake word", near_miss: "Near miss", pre_wake_miss: "Pre-wake miss" }[kind];
}

/** Where a clip's audio came from, in words. */
export function originLabel(origin: Clip["audioOrigin"]): string {
  return origin === "rtsp_aac_32k" ? "RTSP 32k AAC" : "The device's own recording";
}
