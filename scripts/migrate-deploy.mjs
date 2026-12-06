#!/usr/bin/env node
// Applies pending Prisma migrations to the SQLite database while other processes
// (the previous pod during a rolling update) still have it open.
//
// `prisma migrate deploy` cannot do that: Prisma's schema engine needs the
// SQLite file to itself and fails with "database is locked" while even one idle
// connection is open, so a new pod's migrate step would never finish while the
// old pod is serving. This script uses better-sqlite3 with a busy timeout, which
// shares the file like the app does, and records each migration in
// `_prisma_migrations` exactly as Prisma does (SHA-256 checksum of
// migration.sql, epoch-millisecond timestamps), so `prisma migrate status` and
// later `prisma migrate deploy` runs agree with it.
//
// Usage: node scripts/migrate-deploy.mjs   (reads DATABASE_URL, like the app)

import Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const rawUrl = process.env.DATABASE_URL ?? "file:./data/dev.db";
const dbPath = path.resolve(rawUrl.startsWith("file:") ? rawUrl.slice(5) : rawUrl);
const migrationsDir = path.resolve(process.env.MIGRATIONS_DIR ?? "prisma/migrations");

fs.mkdirSync(path.dirname(dbPath), { recursive: true });
const db = new Database(dbPath);
db.pragma("journal_mode = WAL");
// Wait for other writers instead of failing at once.
db.pragma("busy_timeout = 30000");

db.exec(`CREATE TABLE IF NOT EXISTS "_prisma_migrations" (
    "id"                    TEXT PRIMARY KEY NOT NULL,
    "checksum"              TEXT NOT NULL,
    "finished_at"           DATETIME,
    "migration_name"        TEXT NOT NULL,
    "logs"                  TEXT,
    "rolled_back_at"        DATETIME,
    "started_at"            DATETIME NOT NULL DEFAULT current_timestamp,
    "applied_steps_count"   INTEGER UNSIGNED NOT NULL DEFAULT 0
)`);

const rows = db
  .prepare(`SELECT migration_name, finished_at, rolled_back_at FROM "_prisma_migrations"`)
  .all();

// Same rule as Prisma: a started migration that neither finished nor was marked
// rolled back blocks everything until someone resolves it.
const failed = rows.filter((r) => r.finished_at === null && r.rolled_back_at === null);
if (failed.length > 0) {
  console.error(
    `Migration ${failed.map((r) => r.migration_name).join(", ")} failed earlier and was not resolved. ` +
      "Fix the database, then run `npx prisma migrate resolve --applied <name>` or `--rolled-back <name>`.",
  );
  process.exit(1);
}

const applied = new Set(rows.filter((r) => r.finished_at !== null && r.rolled_back_at === null).map((r) => r.migration_name));
const pending = fs
  .readdirSync(migrationsDir, { withFileTypes: true })
  .filter((d) => d.isDirectory() && fs.existsSync(path.join(migrationsDir, d.name, "migration.sql")))
  .map((d) => d.name)
  .sort()
  .filter((name) => !applied.has(name));

if (pending.length === 0) {
  console.log("No pending migrations to apply.");
  db.close();
  process.exit(0);
}

const insert = db.prepare(
  `INSERT INTO "_prisma_migrations" (id, checksum, migration_name, started_at, applied_steps_count) VALUES (?, ?, ?, ?, 0)`,
);
const finish = db.prepare(`UPDATE "_prisma_migrations" SET finished_at = ?, applied_steps_count = 1 WHERE id = ?`);
const fail = db.prepare(`UPDATE "_prisma_migrations" SET logs = ? WHERE id = ?`);

// Foreign keys off for this connection, as Prisma's generated migrations
// intend: they rebuild a table by copying it and dropping the original, and
// with foreign keys on, that DROP would cascade-delete rows in tables that
// reference it. The migrations' own `PRAGMA foreign_keys=OFF` is a no-op inside
// the transaction below, so it has to happen here, before BEGIN.
db.pragma("foreign_keys = OFF");

for (const name of pending) {
  const sql = fs.readFileSync(path.join(migrationsDir, name, "migration.sql"));
  const id = randomUUID();
  insert.run(id, createHash("sha256").update(sql).digest("hex"), name, Date.now());
  try {
    // One transaction holding the write lock from the start: another process
    // (the previous pod) cannot write between a rebuild's copy and its DROP,
    // where the row would be lost. Its writes wait for COMMIT instead.
    db.exec("BEGIN IMMEDIATE");
    db.exec(sql.toString("utf8"));
    db.exec("COMMIT");
  } catch (err) {
    if (db.inTransaction) db.exec("ROLLBACK");
    fail.run(String(err?.stack ?? err), id);
    console.error(`Migration ${name} failed and was rolled back:`, err);
    process.exit(1);
  }
  finish.run(Date.now(), id);
  console.log(`Applied migration ${name}`);
}

console.log(`${pending.length} migration(s) applied.`);
db.close();
