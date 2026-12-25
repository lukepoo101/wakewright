import type { Database } from "bun:sqlite";

// Automatic camera stream resets (ADR 0024); see 0011_stream_resets.sql.

export type ResetOutcome = "worked" | "not_helped" | "unknown";

export interface StreamResetRow {
  id: string;
  device_id: string;
  state: "restoring" | "watching" | "done";
  unavailable_since: string;
  started_at: string;
  on_attempts: number;
  next_try_at: string | null;
  last_error: string | null;
  on_confirmed_at: string | null;
  watch_until: string | null;
  outcome: ResetOutcome | null;
  finished_at: string | null;
}

export function insertReset(
  db: Database,
  r: { id: string; deviceId: string; unavailableSince: string; at: string; nextTryAt: string },
): void {
  db.query(
    `INSERT INTO stream_resets (id, device_id, state, unavailable_since, started_at, next_try_at)
     VALUES (?, ?, 'restoring', ?, ?, ?)`,
  ).run(r.id, r.deviceId, r.unavailableSince, r.at, r.nextTryAt);
}

export function getReset(db: Database, id: string): StreamResetRow | null {
  return db.query<StreamResetRow, [string]>("SELECT * FROM stream_resets WHERE id = ?").get(id);
}

export function openResets(db: Database): StreamResetRow[] {
  return db
    .query<StreamResetRow, []>("SELECT * FROM stream_resets WHERE state != 'done' ORDER BY id")
    .all();
}

/** A device's resets, newest first. */
export function recentResets(db: Database, deviceId: string, limit: number): StreamResetRow[] {
  return db
    .query<StreamResetRow, [string, number]>(
      "SELECT * FROM stream_resets WHERE device_id = ? ORDER BY started_at DESC, id DESC LIMIT ?",
    )
    .all(deviceId, limit);
}

/** Streaming may be off on this device because of Wakewright. */
export function resetRestoring(db: Database, deviceId: string): boolean {
  return (
    db
      .query<{ n: number }, [string]>(
        "SELECT count(*) AS n FROM stream_resets WHERE device_id = ? AND state = 'restoring'",
      )
      .get(deviceId)?.n !== 0
  );
}

export function setNextTry(db: Database, id: string, nextTryAt: string): void {
  db.query("UPDATE stream_resets SET next_try_at = ?2 WHERE id = ?1").run(id, nextTryAt);
}

export function recordOnFailure(
  db: Database,
  id: string,
  f: { error: string; nextTryAt: string },
): void {
  db.query(
    `UPDATE stream_resets SET on_attempts = on_attempts + 1, last_error = ?2, next_try_at = ?3
     WHERE id = ?1 AND state = 'restoring'`,
  ).run(id, f.error, f.nextTryAt);
}

export function markOn(db: Database, id: string, at: string, watchUntil: string): void {
  db.query(
    `UPDATE stream_resets SET state = 'watching', on_confirmed_at = ?2, watch_until = ?3,
       next_try_at = NULL, last_error = NULL
     WHERE id = ?1 AND state = 'restoring'`,
  ).run(id, at, watchUntil);
}

export function extendWatch(db: Database, id: string, watchUntil: string): void {
  db.query("UPDATE stream_resets SET watch_until = ?2 WHERE id = ?1 AND state = 'watching'").run(
    id,
    watchUntil,
  );
}

export function finishReset(db: Database, id: string, outcome: ResetOutcome, at: string): void {
  db.query(
    `UPDATE stream_resets SET state = 'done', outcome = ?2, finished_at = ?3
     WHERE id = ?1 AND state = 'watching'`,
  ).run(id, outcome, at);
}
