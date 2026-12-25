import type { Database } from "bun:sqlite";

// Devices, their encrypted passwords and their collection status.

export interface DeviceRow {
  id: string;
  name: string;
  source: string;
  config_json: string;
  secret_id: string | null;
  cursor_json: string | null;
  reported_json: string | null;
  reported_at: string | null;
  last_poll_at: string | null;
  last_success_at: string | null;
  last_error_code: string | null;
  last_error: string | null;
  failures: number;
  gaps: number;
  last_gap_at: string | null;
  created_at: string;
  updated_at: string;
  removed_at: string | null;
  // The pre-wake ring's RTSPS settings (ADR 0022); off by default.
  rtsp_enabled: 0 | 1;
  rtsp_port: number | null;
  rtsp_username: string | null;
  rtsp_secret_id: string | null;
  rtsp_pre_roll_seconds: number | null;
  rtsp_tls_sha256: string | null;
  /** Store context recordings (ADR 0023); only ever 1 while the ring is on. */
  rtsp_context: 0 | 1;
  /** Reset a stream stuck on 503 (ADR 0024); only ever 1 while the ring is on. */
  rtsp_auto_reset: 0 | 1;
}

export interface DeviceWithCounts extends DeviceRow {
  clips: number;
  last_clip_at: string | null;
}

const WITH_COUNTS = `
  SELECT d.*, count(c.id) AS clips, max(c.captured_at) AS last_clip_at
  FROM devices d LEFT JOIN clips c ON c.device_id = d.id`;

export function listDevices(db: Database): DeviceWithCounts[] {
  return db
    .query<DeviceWithCounts, []>(
      `${WITH_COUNTS} WHERE d.removed_at IS NULL GROUP BY d.id ORDER BY d.name COLLATE NOCASE`,
    )
    .all();
}

export function getDevice(db: Database, id: string): DeviceWithCounts | null {
  return db
    .query<DeviceWithCounts, [string]>(
      `${WITH_COUNTS} WHERE d.id = ? AND d.removed_at IS NULL GROUP BY d.id`,
    )
    .get(id);
}

export function deviceNameTaken(db: Database, name: string, exceptId?: string): boolean {
  return (
    db
      .query<{ n: number }, [string, string]>(
        "SELECT count(*) AS n FROM devices WHERE name = ? AND removed_at IS NULL AND id != ?",
      )
      .get(name, exceptId ?? "")?.n !== 0
  );
}

export function insertDevice(
  db: Database,
  d: { id: string; name: string; source: string; configJson: string; secretId: string; at: string },
): void {
  db.query(
    `INSERT INTO devices (id, name, source, config_json, secret_id, created_at, updated_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)`,
  ).run(d.id, d.name, d.source, d.configJson, d.secretId, d.at);
}

/**
 * Saves edited settings. A changed address resets what was learnt from the
 * old one (cursor, reported state, status) and turns context recordings and
 * stream resets off, because it may be another device.
 */
export function updateDevice(
  db: Database,
  id: string,
  d: { name: string; configJson: string; secretId: string | null; at: string; reset: boolean },
): void {
  db.query(
    `UPDATE devices SET name = ?2, config_json = ?3, secret_id = coalesce(?4, secret_id),
       updated_at = ?5,
       cursor_json = CASE WHEN ?6 THEN NULL ELSE cursor_json END,
       reported_json = CASE WHEN ?6 THEN NULL ELSE reported_json END,
       reported_at = CASE WHEN ?6 THEN NULL ELSE reported_at END,
       last_error_code = CASE WHEN ?6 THEN NULL ELSE last_error_code END,
       last_error = CASE WHEN ?6 THEN NULL ELSE last_error END,
       failures = CASE WHEN ?6 THEN 0 ELSE failures END,
       rtsp_context = CASE WHEN ?6 THEN 0 ELSE rtsp_context END,
       rtsp_auto_reset = CASE WHEN ?6 THEN 0 ELSE rtsp_auto_reset END
     WHERE id = ?1`,
  ).run(id, d.name, d.configJson, d.secretId, d.at, d.reset ? 1 : 0);
}

/** Removes a device from collection, forgetting its passwords; its clips stay. */
export function removeDevice(db: Database, id: string, at: string): void {
  db.query(
    `UPDATE devices SET removed_at = ?2, secret_id = NULL, updated_at = ?2,
       rtsp_enabled = 0, rtsp_secret_id = NULL, rtsp_context = 0,
       rtsp_auto_reset = 0
     WHERE id = ?1`,
  ).run(id, at);
}

export interface RtspColumns {
  enabled: boolean;
  port: number;
  username: string;
  preRollSeconds: number;
  tlsSha256: string | null;
  /**
   * Store context recordings. Null keeps the stored choice, which was made for
   * one stream: a new port turns it off. Off when the ring is.
   */
  context: boolean | null;
  /** Reset a stream stuck on 503 (ADR 0024). Kept and turned off as `context` is. */
  autoReset: boolean | null;
  /** A new password's secret; null keeps the stored one. */
  secretId: string | null;
}

/** Saves the pre-wake ring settings, or forgets them (and the password) with null. */
export function setDeviceRtsp(db: Database, id: string, rtsp: RtspColumns | null, at: string) {
  if (rtsp === null) {
    db.query(
      `UPDATE devices SET rtsp_enabled = 0, rtsp_port = NULL, rtsp_username = NULL,
         rtsp_secret_id = NULL, rtsp_pre_roll_seconds = NULL, rtsp_tls_sha256 = NULL,
         rtsp_context = 0, rtsp_auto_reset = 0, updated_at = ?2
       WHERE id = ?1`,
    ).run(id, at);
    return;
  }
  db.query(
    `UPDATE devices SET rtsp_enabled = ?2, rtsp_port = ?3, rtsp_username = ?4,
       rtsp_secret_id = coalesce(?5, rtsp_secret_id), rtsp_pre_roll_seconds = ?6,
       rtsp_tls_sha256 = ?7, updated_at = ?8,
       rtsp_context = CASE WHEN ?2 = 0 THEN 0
         ELSE coalesce(?9, CASE WHEN rtsp_port IS ?3 THEN rtsp_context ELSE 0 END) END,
       rtsp_auto_reset = CASE WHEN ?2 = 0 THEN 0
         ELSE coalesce(?10, CASE WHEN rtsp_port IS ?3 THEN rtsp_auto_reset ELSE 0 END) END
     WHERE id = ?1`,
  ).run(
    id,
    rtsp.enabled ? 1 : 0,
    rtsp.port,
    rtsp.username,
    rtsp.secretId,
    rtsp.preRollSeconds,
    rtsp.tlsSha256,
    at,
    rtsp.context === null ? null : rtsp.context ? 1 : 0,
    rtsp.autoReset === null ? null : rtsp.autoReset ? 1 : 0,
  );
}

/** Turns the ring (with context recordings and stream resets) off and drops its password and pin; keeps port, username and pre-roll. */
export function forgetRtspCredentials(db: Database, id: string, at: string): void {
  db.query(
    `UPDATE devices SET rtsp_enabled = 0, rtsp_secret_id = NULL, rtsp_tls_sha256 = NULL,
       rtsp_context = 0, rtsp_auto_reset = 0,
       updated_at = ?2
     WHERE id = ?1`,
  ).run(id, at);
}

/** Devices with the pre-wake ring turned on. */
export function rtspDevices(db: Database): DeviceRow[] {
  return db
    .query<DeviceRow, []>("SELECT * FROM devices WHERE rtsp_enabled = 1 AND removed_at IS NULL")
    .all();
}

export function recordPollSuccess(
  db: Database,
  id: string,
  s: {
    at: string;
    cursorJson: string;
    reportedJson: string;
    reportedAt: string | null;
    gap: boolean;
  },
): void {
  db.query(
    `UPDATE devices SET last_poll_at = ?2, last_success_at = ?2, last_error_code = NULL,
       last_error = NULL, failures = 0, cursor_json = ?3,
       reported_json = ?4, reported_at = coalesce(?5, reported_at),
       gaps = gaps + ?6, last_gap_at = CASE WHEN ?6 THEN ?2 ELSE last_gap_at END
     WHERE id = ?1`,
  ).run(id, s.at, s.cursorJson, s.reportedJson, s.reportedAt, s.gap ? 1 : 0);
}

/** Forgets what was read from a device, so its next poll reads it again. */
export function invalidateReported(db: Database, id: string): void {
  db.query("UPDATE devices SET reported_at = NULL WHERE id = ?").run(id);
}

export function recordPollFailure(
  db: Database,
  id: string,
  f: { at: string; code: string; message: string },
): number {
  const row = db
    .query<{ failures: number }, [string, string, string, string]>(
      `UPDATE devices SET last_poll_at = ?2, last_error_code = ?3, last_error = ?4,
         failures = failures + 1
       WHERE id = ?1 RETURNING failures`,
    )
    .get(id, f.at, f.code, f.message);
  return row?.failures ?? 0;
}

// Secrets ----------------------------------------------------------------

export function insertSecret(
  db: Database,
  s: { id: string; kind: string; ciphertext: Uint8Array; keyVersion: number; at: string },
): void {
  db.query(
    "INSERT INTO secrets (id, kind, ciphertext, key_version, created_at) VALUES (?, ?, ?, ?, ?)",
  ).run(s.id, s.kind, s.ciphertext, s.keyVersion, s.at);
}

export function getSecret(db: Database, id: string): Uint8Array | null {
  const row = db
    .query<{ ciphertext: Uint8Array }, [string]>("SELECT ciphertext FROM secrets WHERE id = ?")
    .get(id);
  return row ? new Uint8Array(row.ciphertext) : null;
}

/** Deletes device and RTSP passwords no device refers to any more. */
export function deleteUnusedSecrets(db: Database): void {
  db.run(
    `DELETE FROM secrets WHERE kind = 'device_password'
       AND id NOT IN (SELECT secret_id FROM devices WHERE secret_id IS NOT NULL)`,
  );
  db.run(
    `DELETE FROM secrets WHERE kind = 'rtsp_password'
       AND id NOT IN (SELECT rtsp_secret_id FROM devices WHERE rtsp_secret_id IS NOT NULL)`,
  );
}
