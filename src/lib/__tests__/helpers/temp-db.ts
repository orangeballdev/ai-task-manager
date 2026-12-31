// A throwaway SQLite database with every Prisma migration applied, for tests that exercise
// real DB code (route handlers, stores). Call before importing anything that loads
// src/lib/db.ts — it reads DATABASE_URL once, at import time.
import Database from "better-sqlite3";
import fs from "fs";
import os from "os";
import path from "path";

/** Memory-backed where the system has it (Linux) and TMPDIR doesn't say otherwise: the tests' own writes sync too. */
function tempRoot(): string {
  if (process.env.TMPDIR) return os.tmpdir();
  try {
    fs.accessSync("/dev/shm", fs.constants.W_OK);
    return "/dev/shm";
  } catch {
    return os.tmpdir();
  }
}

export function createTempDatabase(prefix = "ctm-test-"): { dir: string; dbPath: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(tempRoot(), prefix));
  // In a folder of its own, as in a deployment: agents and git can't reach what lies beside it.
  const dbPath = path.join(dir, "db", "test.db");
  fs.mkdirSync(path.dirname(dbPath));
  const migrationsDir = path.resolve(__dirname, "../../../../prisma/migrations");
  // Migrated in memory and written once: on disk, every statement of every migration waits for
  // its own sync (over a minute per test file on a slow disk).
  const db = new Database(":memory:");
  for (const name of fs.readdirSync(migrationsDir).sort()) {
    const file = path.join(migrationsDir, name, "migration.sql");
    if (fs.existsSync(file)) db.exec(fs.readFileSync(file, "utf8"));
  }
  fs.writeFileSync(dbPath, db.serialize());
  db.close();
  process.env.DATABASE_URL = `file:${dbPath}`;
  return { dir, dbPath, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
