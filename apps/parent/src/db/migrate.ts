import type { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { schemaVersion } from "./db.ts";
// Migrations are imported as text so they are bundled into the server build;
// add each new file here. A test checks this list against the directory.
import m0001 from "./migrations/0001_init.sql" with { type: "text" };
import m0002 from "./migrations/0002_clip_settings_and_clipping.sql" with { type: "text" };
import m0003 from "./migrations/0003_judging.sql" with { type: "text" };
import m0004 from "./migrations/0004_managed_workers.sql" with { type: "text" };
import m0005 from "./migrations/0005_judge_instances.sql" with { type: "text" };
import m0006 from "./migrations/0006_collection_sessions.sql" with { type: "text" };
import m0007 from "./migrations/0007_listening_judges.sql" with { type: "text" };
import m0008 from "./migrations/0008_rtsp_prewake.sql" with { type: "text" };
import m0009 from "./migrations/0009_prewake_misses.sql" with { type: "text" };
import m0010 from "./migrations/0010_context_recordings.sql" with { type: "text" };
import m0011 from "./migrations/0011_stream_resets.sql" with { type: "text" };

export interface Migration {
  version: number;
  name: string;
  sql: string;
  /**
   * The migration rebuilds a table other tables reference (DROP and
   * RENAME), so it runs with foreign key enforcement off and is checked
   * with PRAGMA foreign_key_check before it commits. SQLite's procedure
   * for schema changes ALTER TABLE cannot make.
   */
  rebuildsTables?: boolean;
}

export const migrations: readonly Migration[] = [
  { version: 1, name: "0001_init", sql: m0001 },
  { version: 2, name: "0002_clip_settings_and_clipping", sql: m0002 },
  { version: 3, name: "0003_judging", sql: m0003 },
  { version: 4, name: "0004_managed_workers", sql: m0004 },
  { version: 5, name: "0005_judge_instances", sql: m0005 },
  { version: 6, name: "0006_collection_sessions", sql: m0006 },
  { version: 7, name: "0007_listening_judges", sql: m0007 },
  { version: 8, name: "0008_rtsp_prewake", sql: m0008 },
  { version: 9, name: "0009_prewake_misses", sql: m0009, rebuildsTables: true },
  { version: 10, name: "0010_context_recordings", sql: m0010 },
  { version: 11, name: "0011_stream_resets", sql: m0011 },
];

export interface MigrateResult {
  from: number;
  to: number;
  backup?: string;
}

// Applies pending migrations in order, one transaction each, tracked by
// PRAGMA user_version. Forward only. Before changing an existing schema it
// writes a `VACUUM INTO` copy to backupDir, and it refuses to touch a schema
// newer than this build knows. A migration that rebuilds a referenced table
// runs with foreign keys off (they cannot be turned off inside a
// transaction) and must leave no violation behind.
export function migrate(
  db: Database,
  options: { backupDir?: string; list?: readonly Migration[] } = {},
): MigrateResult {
  const list = options.list ?? migrations;
  const from = schemaVersion(db);
  const latest = list.at(-1)?.version ?? 0;
  if (from > latest) {
    throw new Error(
      `Database schema version ${from} is newer than this build knows (${latest}). ` +
        "Run a newer Wakewright or restore a backup.",
    );
  }
  const pending = list.filter((m) => m.version > from);
  if (pending.length === 0) return { from, to: from };

  let backup: string | undefined;
  if (from > 0 && options.backupDir) {
    mkdirSync(options.backupDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    backup = join(options.backupDir, `pre-migrate-v${from}-${stamp}.sqlite3`);
    db.query("VACUUM INTO ?").run(backup);
  }

  for (const m of pending) {
    const enforced =
      db.query<{ foreign_keys: number }, []>("PRAGMA foreign_keys").get()?.foreign_keys === 1;
    const off = m.rebuildsTables === true && enforced;
    if (off) db.run("PRAGMA foreign_keys = OFF");
    try {
      db.transaction(() => {
        db.run(m.sql);
        if (m.rebuildsTables) {
          const broken = db.query("PRAGMA foreign_key_check").all();
          if (broken.length > 0) {
            throw new Error(
              `Migration ${m.name} would leave ${broken.length} broken foreign key(s): ` +
                JSON.stringify(broken.slice(0, 5)),
            );
          }
        }
        db.run(`PRAGMA user_version = ${m.version}`);
      })();
    } finally {
      if (off) db.run("PRAGMA foreign_keys = ON");
    }
  }
  return { from, to: latest, backup };
}
