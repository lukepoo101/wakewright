import type { Database } from "bun:sqlite";

// Automatic camera stream resets (ADR 0024); see 0011_stream_resets.sql.

export type ResetOutcome = "worked" | "not_helped" | "not_switched" | "unknown";

export interface StreamResetRow {
  id: string;
  device_id: string;
  /** JSON {source, config}: the tablet that was switched off. */
  target_json: string;
  state: "restoring" | "watching" | "done";
  unavailable_since: string;
  started_at: string;
  on_written: 0 | 1;
  on_attempts: number;
  last_error: string | null;
  on_confirmed_at: string | null;
  outcome: ResetOutcome | null;
  finished_at: string | null;
}

export function insertReset(
  db: Database,
  r: { id: string; deviceId: string; targetJson: string; unavailableSince: string; at: string },
): void {
  db.query(
    `INSERT INTO stream_resets (id, device_id, target_json, state, unavailable_since, started_at)
     VALUES (?, ?, ?, 'restoring', ?, ?)`,
  ).run(r.id, r.deviceId, r.targetJson, r.unavailableSince, r.at);
}

export function getReset(db: Database, id: string): StreamResetRow | null {
  return db.query<StreamResetRow, [string]>("SELECT * FROM stream_resets WHERE id = ?").get(id);
}

export function openResets(db: Database): StreamResetRow[] {
  return db
    .query<StreamResetRow, []>("SELECT * FROM stream_resets WHERE state != 'done' ORDER BY id")
    .all();
}

/** A device's resets, newest first: in the order stored, whatever the clock said. */
export function recentResets(db: Database, deviceId: string, limit: number): StreamResetRow[] {
  return db
    .query<StreamResetRow, [string, number]>(
      "SELECT * FROM stream_resets WHERE device_id = ? ORDER BY rowid DESC LIMIT ?",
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

export function markOnWritten(db: Database, id: string): void {
  db.query("UPDATE stream_resets SET on_written = 1 WHERE id = ?").run(id);
}

export function recordError(db: Database, id: string, error: string): void {
  db.query("UPDATE stream_resets SET last_error = ?2 WHERE id = ?1").run(id, error);
}

export function recordOnFailure(db: Database, id: string, error: string): void {
  db.query(
    `UPDATE stream_resets SET on_attempts = on_attempts + 1, last_error = ?2
     WHERE id = ?1 AND state = 'restoring'`,
  ).run(id, error);
}

export function markOn(db: Database, id: string, at: string): void {
  db.query(
    `UPDATE stream_resets SET state = 'watching', on_confirmed_at = ?2, last_error = NULL
     WHERE id = ?1 AND state = 'restoring'`,
  ).run(id, at);
}

/** The tablet reports streaming on although "on" was never written. */
export function finishNotSwitched(db: Database, id: string, at: string): void {
  db.query(
    `UPDATE stream_resets SET state = 'done', outcome = 'not_switched', on_confirmed_at = ?2,
       finished_at = ?2
     WHERE id = ?1 AND state = 'restoring'`,
  ).run(id, at);
}

export function finishReset(db: Database, id: string, outcome: ResetOutcome, at: string): void {
  db.query(
    `UPDATE stream_resets SET state = 'done', outcome = ?2, finished_at = ?3
     WHERE id = ?1 AND state = 'watching'`,
  ).run(id, outcome, at);
}
