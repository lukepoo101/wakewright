import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase, schemaVersion } from "../src/db/db.ts";
import { type Migration, migrate, migrations } from "../src/db/migrate.ts";
import { EMPTY_FINGERPRINT, fingerprint } from "../src/judge-settings.ts";

const migrationsDir = join(import.meta.dir, "../src/db/migrations");

describe("migrations", () => {
  test("the fingerprint 0005 writes is that of settings that change nothing", () => {
    expect(fingerprint([], {})).toBe(EMPTY_FINGERPRINT);
  });

  test("every .sql file is listed once, in order, numbered from 1", () => {
    const files = readdirSync(migrationsDir)
      .filter((f) => f.endsWith(".sql"))
      .sort();
    expect(migrations.map((m) => `${m.name}.sql`)).toEqual(files);
    expect(migrations.map((m) => m.version)).toEqual(files.map((_, i) => i + 1));
    for (const m of migrations)
      expect(m.name.startsWith(String(m.version).padStart(4, "0"))).toBe(true);
  });

  test("apply to an empty database, then do nothing on a second run", () => {
    const db = openDatabase(":memory:");
    expect(migrate(db)).toEqual({ from: 0, to: migrations.length, backup: undefined });
    expect(schemaVersion(db)).toBe(migrations.length);
    expect(migrate(db)).toEqual({ from: migrations.length, to: migrations.length });
    const row = db.query<{ instance_id: string }, []>("SELECT instance_id FROM instance").get();
    expect(row?.instance_id).toMatch(/^[0-9a-f]{32}$/);
  });

  test("refuse a schema newer than this build knows", () => {
    const db = openDatabase(":memory:");
    db.run("PRAGMA user_version = 999");
    expect(() => migrate(db)).toThrow(/newer than this build knows/);
  });

  test("back up an existing database before upgrading it", () => {
    const dir = mkdtempSync(join(tmpdir(), "wakewright-migrate-"));
    const db = openDatabase(join(dir, "db.sqlite3"));
    const list: Migration[] = [
      { version: 1, name: "0001_a", sql: "CREATE TABLE a (x INTEGER) STRICT;" },
      {
        version: 2,
        name: "0002_b",
        sql: "CREATE TABLE b (y INTEGER) STRICT; INSERT INTO b VALUES (1);",
      },
    ];
    expect(
      migrate(db, { backupDir: join(dir, "backups"), list: list.slice(0, 1) }).backup,
    ).toBeUndefined();

    const result = migrate(db, { backupDir: join(dir, "backups"), list });
    expect(result).toMatchObject({ from: 1, to: 2 });
    expect(result.backup).toBeString();
    const backup = openDatabase(result.backup as string);
    expect(schemaVersion(backup)).toBe(1);
    expect(db.query("SELECT y FROM b").all()).toEqual([{ y: 1 }]);
  });

  test("roll back a failing migration and leave the version unchanged", () => {
    const db = openDatabase(":memory:");
    const list: Migration[] = [
      {
        version: 1,
        name: "0001_bad",
        sql: "CREATE TABLE c (z INTEGER); INSERT INTO nope VALUES (1);",
      },
    ];
    expect(() => migrate(db, { list })).toThrow();
    expect(schemaVersion(db)).toBe(0);
    expect(db.query("SELECT name FROM sqlite_master WHERE name = 'c'").all()).toEqual([]);
  });
});

describe("0002: clip settings and clipping", () => {
  // A 0.0.1 database with what the first real devices produced: a device
  // added after it had saved clips, its wake word in both slots, and
  // clips with a few isolated full-scale samples.
  function v1Database() {
    const db = openDatabase(":memory:");
    migrate(db, { list: migrations.slice(0, 1) });
    const settings = JSON.stringify({
      engine: "vsWakeWord",
      wakeWords: ["alexa", "alexa"],
      sensitivity: "Very sensitive",
      fineTune: 3,
    });
    db.run(
      `INSERT INTO devices (id, name, source, config_json, reported_json, created_at, updated_at)
       VALUES ('d1', 'Office', 'kiosk_satellite', '{}', ?, 't', 't')`,
      [JSON.stringify({ engine: "vsWakeWord", wakeWords: ["alexa", "alexa"] })],
    );
    db.run(
      `INSERT INTO blobs (sha256, size, media_type, privacy_class, created_at)
       VALUES ('aa', 1, 'audio/wav', 'audio', 't')`,
    );
    const clip = db.query(
      `INSERT INTO clips (id, device_id, source_ref, audio_sha256, captured_at, ingested_at,
         capture_reason, wake_word, engine, score, threshold, clipped_samples, duration_ms,
         sensitivity_json, source_meta_json)
       VALUES (?, 'd1', ?, 'aa', ?, ?, 'near_miss', 'Alexa', ?, 1, 1, ?, 3000, ?, '{}')`,
    );
    const collected = "2026-11-18T01:26:53.000Z";
    // Handed over when the device was added: recorded days before.
    clip.run("old-micro", "1", "2026-11-08T21:10:42.108Z", collected, "microWakeWord", 0, settings);
    clip.run("old-vs", "2", "2026-11-17T19:02:40.228Z", collected, "vsWakeWord", 25, settings);
    // Collected 10 seconds after it was recorded.
    clip.run("prompt", "3", "2026-11-18T01:26:43.000Z", collected, "vsWakeWord", 1, settings);
    clip.run("no-settings", "4", "2026-11-18T01:26:43.000Z", collected, "vsWakeWord", 0, null);
    return db;
  }

  test("0004 keeps every judge result and its worker's name, and drops reported workers", () => {
    const db = v1Database();
    migrate(db, { list: migrations.slice(0, 3) });
    db.run(
      `INSERT INTO judge_results (clip_id, judge, version, verdict, duration_ms, worker, judged_at)
       VALUES ('prompt', 'stt', 'v1', 'yes', 5, 'old-worker', 't')`,
    );
    db.run(
      `INSERT INTO workers (name, version, judges_json, first_seen_at, last_seen_at)
       VALUES ('old-worker', '0.1.0', '[]', 't', 't')`,
    );
    db.run(
      `INSERT INTO judge_leases (id, clip_id, worker, judges_json, claimed_at, expires_at)
       VALUES ('l1', 'old-vs', 'old-worker', '[]', 't', 't')`,
    );
    migrate(db);
    expect(db.query("SELECT clip_id, worker, verdict FROM judge_results").all()).toEqual([
      { clip_id: "prompt", worker: "old-worker", verdict: "yes" },
    ]);
    expect(db.query("SELECT count(*) AS n FROM workers").get()).toEqual({ n: 0 });
    expect(db.query("SELECT count(*) AS n FROM judge_leases").get()).toEqual({ n: 0 });
  });

  test("0005 makes the three judges instances, keeps every verdict current, and moves offers", () => {
    const db = v1Database();
    migrate(db, { list: migrations.slice(0, 4) });
    const result = db.query(
      `INSERT INTO judge_results (clip_id, judge, version, verdict, duration_ms, worker, judged_at)
       VALUES (?, ?, ?, ?, 5, 'w', ?)`,
    );
    result.run("prompt", "stt", "parakeet+1", "yes", "2026-11-18T01:00:00Z");
    result.run("prompt", "openwakeword", "v0.5.1+1", "no", "2026-11-18T01:00:01Z");
    result.run("old-vs", "stt", "parakeet+0", "no", "2026-11-17T01:00:00Z");
    result.run("old-vs", "someone-elses", "x1", "yes", "2026-11-17T01:00:00Z");
    db.run(
      `INSERT INTO workers (id, name, source, token_sha256, token_created_at, created_at,
         updated_at, allowed_judges_json, offered_judges_json)
       VALUES ('w1', 'w', 'ui', 'h', 't', 't', 't', '["stt"]',
         '[{"name":"stt","version":"parakeet+1","wakeWords":null},
           {"name":"openwakeword","version":"v0.5.1+1","wakeWords":["alexa"]}]')`,
    );
    migrate(db);
    expect(
      db.query("SELECT id, type, weight, fingerprint FROM judge_instances ORDER BY id").all(),
    ).toEqual([
      { id: "microwakeword", type: "microwakeword", weight: 0.3, fingerprint: EMPTY_FINGERPRINT },
      { id: "openwakeword", type: "openwakeword", weight: 0.3, fingerprint: EMPTY_FINGERPRINT },
      { id: "someone-elses", type: "someone-elses", weight: 0.3, fingerprint: EMPTY_FINGERPRINT },
      { id: "stt", type: "stt", weight: 1, fingerprint: EMPTY_FINGERPRINT },
    ]);
    expect(
      db
        .query(
          "SELECT clip_id, instance_id, version, verdict, fingerprint FROM judge_results ORDER BY clip_id, instance_id",
        )
        .all(),
    ).toEqual([
      expect.objectContaining({ clip_id: "old-vs", instance_id: "someone-elses", verdict: "yes" }),
      expect.objectContaining({ clip_id: "old-vs", instance_id: "stt", version: "parakeet+0" }),
      expect.objectContaining({ clip_id: "prompt", instance_id: "openwakeword", verdict: "no" }),
      {
        clip_id: "prompt",
        instance_id: "stt",
        version: "parakeet+1",
        verdict: "yes",
        fingerprint: EMPTY_FINGERPRINT,
      },
    ]);
    // Each type's version is its latest result's, so those results stay current.
    expect(db.query("SELECT id, version FROM judge_types ORDER BY id").all()).toEqual([
      { id: "microwakeword", version: "" },
      { id: "openwakeword", version: "v0.5.1+1" },
      { id: "someone-elses", version: "x1" },
      { id: "stt", version: "parakeet+1" },
    ]);
    const w = db
      .query<{ a: string; o: string }, []>(
        "SELECT allowed_judges_json AS a, offered_judges_json AS o FROM workers",
      )
      .get();
    expect(w?.a).toBe('["stt"]');
    expect(JSON.parse(w?.o ?? "")).toEqual([
      { id: "stt", version: "parakeet+1", wakeWords: null },
      { id: "openwakeword", version: "v0.5.1+1", wakeWords: ["alexa"] },
    ]);
    expect(db.query("SELECT margin, minimum FROM judging_rule").get()).toEqual({
      margin: 0.5,
      minimum: 1,
    });
  });

  test("keeps only settings read close to the clip, each wake word once, and keeps every clip", () => {
    const db = v1Database();
    migrate(db);
    const rows = db
      .query<
        { id: string; sensitivity_json: string | null; clipped_longest_run: number | null },
        []
      >("SELECT id, sensitivity_json, clipped_longest_run FROM clips ORDER BY id")
      .all()
      .map((r) => ({
        ...r,
        sensitivity_json: r.sensitivity_json && JSON.parse(r.sensitivity_json),
      }));
    expect(rows).toEqual([
      { id: "no-settings", sensitivity_json: null, clipped_longest_run: 0 },
      { id: "old-micro", sensitivity_json: null, clipped_longest_run: 0 },
      // NULL: measured from the audio at start-up (clipping.ts).
      { id: "old-vs", sensitivity_json: null, clipped_longest_run: null },
      {
        id: "prompt",
        sensitivity_json: {
          engine: "vsWakeWord",
          wakeWords: ["alexa"],
          sensitivity: "Very sensitive",
          fineTune: 3,
        },
        clipped_longest_run: null,
      },
    ]);
    const device = db
      .query<{ reported_json: string }, []>("SELECT reported_json FROM devices")
      .get();
    expect(JSON.parse(device?.reported_json ?? "{}").wakeWords).toEqual(["alexa"]);
  });

  test("keeps the slot order when a device has different wake words", () => {
    const db = v1Database();
    db.run(
      `UPDATE devices SET reported_json = '{"wakeWords":["hey_jarvis","alexa","hey_jarvis"]}'`,
    );
    migrate(db);
    const device = db
      .query<{ reported_json: string }, []>("SELECT reported_json FROM devices")
      .get();
    expect(JSON.parse(device?.reported_json ?? "{}").wakeWords).toEqual(["hey_jarvis", "alexa"]);
  });
});

describe("0008: the pre-wake ring's settings", () => {
  test("every existing device keeps everything and has the ring off", () => {
    const db = openDatabase(":memory:");
    migrate(db, { list: migrations.slice(0, 7) });
    db.run(
      `INSERT INTO secrets (id, kind, ciphertext, key_version, created_at)
       VALUES ('s1', 'device_password', x'00', 1, 't')`,
    );
    db.run(
      `INSERT INTO devices (id, name, source, config_json, secret_id, cursor_json, created_at,
         updated_at)
       VALUES ('d1', 'Office', 'kiosk_satellite', '{"baseUrl":"http://10.0.0.5:2324"}', 's1',
         '{"activations":"1"}', 't', 't')`,
    );
    migrate(db);
    expect(db.query("SELECT * FROM devices").get()).toMatchObject({
      id: "d1",
      config_json: '{"baseUrl":"http://10.0.0.5:2324"}',
      secret_id: "s1",
      cursor_json: '{"activations":"1"}',
      rtsp_enabled: 0,
      rtsp_port: null,
      rtsp_username: null,
      rtsp_secret_id: null,
      rtsp_pre_roll_seconds: null,
      rtsp_tls_sha256: null,
    });
  });

  test("the database refuses values outside the allowed ranges", () => {
    const db = openDatabase(":memory:");
    migrate(db);
    db.run(
      `INSERT INTO devices (id, name, source, config_json, created_at, updated_at)
       VALUES ('d1', 'Office', 'kiosk_satellite', '{}', 't', 't')`,
    );
    for (const set of [
      "rtsp_enabled = 2",
      "rtsp_port = 0",
      "rtsp_port = 65536",
      "rtsp_pre_roll_seconds = 9",
      "rtsp_pre_roll_seconds = 61",
      `rtsp_tls_sha256 = '${"A".repeat(64)}'`,
      "rtsp_tls_sha256 = 'abc'",
    ]) {
      expect(() => db.run(`UPDATE devices SET ${set}`)).toThrow(/CHECK/);
    }
    db.run(`UPDATE devices SET rtsp_port = 8554, rtsp_tls_sha256 = '${"a".repeat(64)}'`);
  });
});

describe("0009: pre-wake misses rebuild clips", () => {
  // A version 8 database with a row in every table that points at a clip.
  function v8Database() {
    const db = openDatabase(":memory:");
    migrate(db, { list: migrations.slice(0, 8) });
    db.run(
      `INSERT INTO devices (id, name, source, config_json, created_at, updated_at)
       VALUES ('d1', 'Office', 'kiosk_satellite', '{}', 't', 't')`,
    );
    db.run(
      `INSERT INTO blobs (sha256, size, media_type, privacy_class, created_at)
       VALUES ('aa', 1, 'audio/wav', 'audio', 't')`,
    );
    db.run(
      `INSERT INTO collection_sessions (id, device_id, device_name, state, engine, limit_seconds,
         snapshot_json, snapshot_sha256, target_json, created_at)
       VALUES ('s1', 'd1', 'Office', 'ended', 'vsWakeWord', 60, '{}', 'x', '{}', 't')`,
    );
    const clip = db.query(
      `INSERT INTO clips (id, device_id, source_ref, audio_sha256, captured_at, ingested_at,
         capture_reason, wake_word, engine, score, threshold, peak_db, rms_db, clipped_samples,
         duration_ms, sensitivity_json, source_meta_json, clipped_longest_run,
         collection_session_id)
       VALUES (?, 'd1', ?, 'aa', ?, 't', ?, 'alexa', 'vsWakeWord', 0.9, 0.5, -3, -20, 0, 3000,
         '{"engine":"vsWakeWord"}', '{"id":"1"}', 0, ?)`,
    );
    clip.run("c1", "1", "2026-12-10T10:00:00.000Z", "fired", "s1");
    clip.run("c2", "2", "2026-12-10T10:00:05.000Z", "near_miss", null);
    db.run(
      `INSERT INTO workers (id, name, source, token_sha256, token_created_at, created_at,
         updated_at)
       VALUES ('w1', 'worker', 'ui', 'hash', 't', 't', 't')`,
    );
    db.run(
      `INSERT INTO judge_results (clip_id, instance_id, type, version, fingerprint, verdict,
         duration_ms, worker, judged_at)
       VALUES ('c1', 'stt', 'stt', 'v1', 'f', 'yes', 5, 'worker', 't'),
              ('c2', 'stt', 'stt', 'v1', 'f', 'no', 5, 'worker', 't')`,
    );
    db.run(
      `INSERT INTO judge_leases (id, clip_id, worker_id, judges_json, claimed_at, expires_at)
       VALUES ('l1', 'c2', 'w1', '[]', 't', 't')`,
    );
    db.run(
      `INSERT INTO judge_tests (id, instance_id, clip_id, created_at, expires_at)
       VALUES ('t1', 'stt', 'c1', 't', 't')`,
    );
    db.run(
      `INSERT INTO judge_attempts (instance_id, clip_id, at, outcome)
       VALUES ('stt', 'c1', 't', 'verdict')`,
    );
    return db;
  }

  test("keeps every clip, its columns and every row that points at it", () => {
    const db = v8Database();
    const before = db.query("SELECT * FROM clips ORDER BY id").all();
    const results = db.query("SELECT * FROM judge_results ORDER BY clip_id").all();
    migrate(db, { list: migrations.slice(0, 9) });
    expect(schemaVersion(db)).toBe(9);
    const after = db.query("SELECT * FROM clips ORDER BY id").all() as Record<string, unknown>[];
    expect(after).toEqual(
      before.map((row) => ({
        ...(row as object),
        parent_clip_id: null,
        audio_origin: "device_pcm",
        derivation_json: null,
      })),
    );
    expect(db.query("SELECT * FROM judge_results ORDER BY clip_id").all()).toEqual(results);
    expect(db.query("SELECT clip_id FROM judge_leases").all()).toEqual([{ clip_id: "c2" }]);
    expect(db.query("SELECT clip_id FROM judge_tests").all()).toEqual([{ clip_id: "c1" }]);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    // Enforcement is back on, and the children still point at the new table.
    expect(db.query("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
    expect(() => db.run("DELETE FROM clips WHERE id = 'c1'")).toThrow(/FOREIGN KEY/);
    expect(() =>
      db.run(
        `INSERT INTO judge_results (clip_id, instance_id, type, version, fingerprint, verdict,
           duration_ms, worker, judged_at)
         VALUES ('nope', 'stt', 'stt', 'v1', 'f', 'yes', 5, 'worker', 't')`,
      ),
    ).toThrow(/FOREIGN KEY/);
    const indexes = db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'clips' AND sql IS NOT NULL ORDER BY name",
      )
      .all()
      .map((r) => r.name);
    expect(indexes).toEqual([
      "clips_collection_session",
      "clips_device_time",
      "clips_parent",
      "clips_time",
    ]);
  });

  test("a pre-wake miss points at its fired clip, which may then go", () => {
    const db = v8Database();
    migrate(db);
    db.run(
      `INSERT INTO clips (id, device_id, source_ref, audio_sha256, captured_at, ingested_at,
         capture_reason, wake_word, engine, clipped_samples, duration_ms, source_meta_json,
         parent_clip_id, audio_origin, derivation_json)
       VALUES ('p1', 'd1', 'prewake:1:-5000', 'aa', '2026-12-10T09:59:55.000Z', 't',
         'pre_wake_miss', 'alexa', 'vsWakeWord', 0, 3100, '{}', 'c2', 'rtsp_aac_32k', '{}')`,
    );
    expect(() => db.run(`UPDATE clips SET parent_clip_id = 'nope' WHERE id = 'p1'`)).toThrow(
      /FOREIGN KEY/,
    );
    expect(() => db.run("UPDATE clips SET capture_reason = 'other' WHERE id = 'p1'")).toThrow(
      /CHECK/,
    );
    expect(() => db.run("UPDATE clips SET audio_origin = 'mp3' WHERE id = 'p1'")).toThrow(/CHECK/);
    db.run("DELETE FROM judge_results WHERE clip_id = 'c2'");
    db.run("DELETE FROM judge_leases WHERE clip_id = 'c2'");
    db.run("DELETE FROM clips WHERE id = 'c2'");
    expect(db.query("SELECT parent_clip_id FROM clips WHERE id = 'p1'").get()).toEqual({
      parent_clip_id: null,
    });
  });

  test("a rebuild that would break a foreign key is rolled back", () => {
    const db = v8Database();
    const list: Migration[] = [
      ...migrations.slice(0, 8),
      {
        version: 9,
        name: "0009_bad",
        rebuildsTables: true,
        sql: "DELETE FROM clips WHERE id = 'c1';",
      },
    ];
    expect(() => migrate(db, { list })).toThrow(/broken foreign key/);
    expect(schemaVersion(db)).toBe(8);
    expect(db.query("SELECT count(*) AS n FROM clips").get()).toEqual({ n: 2 });
    expect(db.query("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
  });
});

describe("0010: context recordings", () => {
  const v10 = migrations.slice(0, 10);
  // A 0.6.0 database (schema 9) with a judged clip and the ring on.
  function v9Database() {
    const db = openDatabase(":memory:");
    migrate(db, { list: migrations.slice(0, 9) });
    db.run(
      `INSERT INTO devices (id, name, source, config_json, rtsp_enabled, rtsp_port, rtsp_username,
         created_at, updated_at)
       VALUES ('d1', 'Test', 'kiosk_satellite', '{}', 1, 8554, 'u', 't', 't')`,
    );
    db.run(
      `INSERT INTO blobs (sha256, size, media_type, privacy_class, created_at)
       VALUES ('aa', 1, 'audio/wav', 'audio', 't')`,
    );
    for (const id of ["c1", "c2"]) {
      db.run(
        `INSERT INTO clips (id, device_id, source_ref, audio_sha256, captured_at, ingested_at,
           capture_reason, wake_word, engine, clipped_samples, duration_ms, source_meta_json)
         VALUES (?1, 'd1', ?1, 'aa', '2026-12-10T10:00:00.000Z', 't', 'fired', 'alexa',
           'vsWakeWord', 0, 3000, '{}')`,
        [id],
      );
    }
    db.run(
      `INSERT INTO judge_results (clip_id, instance_id, type, version, fingerprint, verdict,
         duration_ms, worker, judged_at)
       VALUES ('c1', 'stt', 'stt', 'v1', 'f', 'yes', 5, 'worker', 't')`,
    );
    return db;
  }
  const dump = (db: ReturnType<typeof openDatabase>) => ({
    schema: db.query("SELECT type, name, tbl_name FROM sqlite_master ORDER BY type, name").all(),
    devices: db.query("SELECT * FROM devices").all(),
    clips: db.query("SELECT * FROM clips ORDER BY id").all(),
    results: db.query("SELECT * FROM judge_results").all(),
    blobs: db.query("SELECT * FROM blobs").all(),
  });
  const saved = `INSERT INTO clip_contexts (clip_id, audio_sha256, clip_start_sample,
      clip_end_sample, total_samples, match_correlation, match_peak_ratio, created_at)
    VALUES ('c1', 'cc', 32000, 80000, 96000, 0.99, 3, 't')`;
  const contextBlob = `INSERT INTO blobs (sha256, size, media_type, privacy_class, created_at)
    VALUES ('cc', 1, 'audio/wav', 'audio_context', 't')`;

  test("adds the setting, off, and changes nothing else", () => {
    const db = v9Database();
    const before = dump(db);
    expect(migrate(db, { list: v10 })).toMatchObject({ from: 9, to: 10 });
    const after = dump(db);
    expect(after.clips).toEqual(before.clips);
    expect(after.results).toEqual(before.results);
    expect(after.blobs).toEqual(before.blobs);
    expect(after.devices).toEqual([{ ...(before.devices[0] as object), rtsp_context: 0 }]);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  test("a row is a whole recording or a reason, and goes with its clip", () => {
    const db = v9Database();
    migrate(db, { list: v10 });
    db.run(contextBlob);
    for (const values of [
      "('c1', NULL, NULL, NULL, NULL, NULL, NULL, NULL, 't')", // neither
      "('c1', 'gap', 'cc', 0, 1, 1, 1, 1, 't')", // both
      "('c1', NULL, 'cc', 5, 5, 9, 1, 1, 't')", // an empty clip
      "('c1', NULL, 'cc', 0, 9, 8, 1, 1, 't')", // ends before the clip does
      "('c1', 'because', NULL, NULL, NULL, NULL, NULL, NULL, 't')",
    ]) {
      expect(() =>
        db.run(
          `INSERT INTO clip_contexts (clip_id, reason, audio_sha256, clip_start_sample,
             clip_end_sample, total_samples, match_correlation, match_peak_ratio, created_at)
           VALUES ${values}`,
        ),
      ).toThrow(/CHECK/);
    }
    db.run(saved);
    db.run("DELETE FROM judge_results");
    db.run("DELETE FROM clips WHERE id = 'c1'");
    expect(db.query("SELECT * FROM clip_contexts").all()).toEqual([]);
  });

  test("0.6.0 refuses the new schema; the SQL in ADR 0023 takes it back whole", async () => {
    const db = v9Database();
    const before = dump(db);
    const old = migrations.slice(0, 9);
    migrate(db, { list: v10 });
    db.run(contextBlob);
    db.run(saved);
    expect(() => migrate(db, { list: old })).toThrow(/newer than this build knows/);

    const [files, rollback] = await adrSql();
    expect(db.query(files).all()).toEqual([{ sha256: "cc" }]);
    db.run(rollback);
    expect(dump(db)).toEqual(before);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(migrate(db, { list: old })).toEqual({ from: 9, to: 9 });
    // And forward again later.
    expect(migrate(db, { list: v10 })).toMatchObject({ from: 9, to: 10 });
  });

  test("the way back keeps a recording's file that is also a clip's own audio", async () => {
    const db = v9Database();
    migrate(db, { list: v10 });
    db.run(contextBlob);
    db.run(saved);
    db.run("UPDATE clips SET audio_sha256 = 'cc' WHERE id = 'c1'");
    const clips = db.query("SELECT * FROM clips ORDER BY id").all();
    const [files, rollback] = await adrSql();
    expect(db.query(files).all()).toEqual([]);
    db.run(rollback);
    expect(db.query("SELECT * FROM clips ORDER BY id").all()).toEqual(clips);
    expect(db.query("SELECT privacy_class FROM blobs WHERE sha256 = 'cc'").all()).toEqual([
      { privacy_class: "audio" },
    ]);
    expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  /** The ADR's two SQL blocks: which files to delete, then the way back. */
  async function adrSql(): Promise<[string, string]> {
    const adr = await Bun.file(
      join(import.meta.dir, "../../../docs/adr/0023-context-recordings.md"),
    ).text();
    const blocks = [...adr.matchAll(/```sql\n([\s\S]*?)```/g)].map((m) => m[1] as string);
    expect(blocks).toHaveLength(2);
    return blocks as [string, string];
  }
});

describe("0011: camera stream resets", () => {
  function v10Database() {
    const db = openDatabase(":memory:");
    migrate(db, { list: migrations.slice(0, 10) });
    db.run(
      `INSERT INTO devices (id, name, source, config_json, rtsp_enabled, rtsp_port, rtsp_username,
         rtsp_context, created_at, updated_at)
       VALUES ('d1', 'Test', 'kiosk_satellite', '{}', 1, 8554, 'u', 1, 't', 't')`,
    );
    return db;
  }
  const dump = (db: ReturnType<typeof openDatabase>) => ({
    schema: db.query("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all(),
    devices: db.query("SELECT * FROM devices").all(),
  });

  test("adds the option, off, and changes nothing else", () => {
    const db = v10Database();
    const [before] = dump(db).devices as object[];
    expect(migrate(db)).toMatchObject({ from: 10, to: 11 });
    expect(dump(db).devices).toEqual([{ ...before, rtsp_auto_reset: 0 }]);
  });

  test("allows one unfinished reset per device", () => {
    const db = v10Database();
    migrate(db);
    const add = (id: string) =>
      db.run(
        `INSERT INTO stream_resets (id, device_id, target_json, state, unavailable_since, started_at)
         VALUES (?, 'd1', '{}', 'restoring', 't', 't')`,
        [id],
      );
    add("r1");
    expect(() => add("r2")).toThrow(/UNIQUE/);
    expect(() => db.run("UPDATE stream_resets SET state = 'done'")).toThrow(/CHECK/);
  });

  test("0.7.0 refuses the new schema; the SQL in ADR 0024 takes it back whole", async () => {
    const db = v10Database();
    const before = dump(db);
    const old = migrations.slice(0, 10);
    migrate(db);
    expect(() => migrate(db, { list: old })).toThrow(/newer than this build knows/);
    const adr = await Bun.file(
      join(import.meta.dir, "../../../docs/adr/0024-camera-stream-resets.md"),
    ).text();
    const [check, rollback] = [...adr.matchAll(/```sql\n([\s\S]*?)```/g)].map(
      (m) => m[1] as string,
    ) as [string, string];
    expect(db.query(check).all()).toEqual([]);
    db.run(rollback);
    expect(dump(db)).toEqual(before);
    expect(migrate(db, { list: old })).toEqual({ from: 10, to: 10 });
    expect(migrate(db)).toMatchObject({ from: 10, to: 11 });
  });
});
