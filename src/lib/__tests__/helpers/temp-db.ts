// A throwaway SQLite database with every Prisma migration applied, for tests that exercise
// real DB code (route handlers, stores). Call before importing anything that loads
// src/lib/db.ts — it reads DATABASE_URL once, at import time.
import Database from "better-sqlite3";
import fs from "fs";
import os from "os";
import path from "path";

export function createTempDatabase(prefix = "ctm-test-"): { dir: string; dbPath: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(dir, "test.db");
  const migrationsDir = path.resolve(__dirname, "../../../../prisma/migrations");
  const db = new Database(dbPath);
  for (const name of fs.readdirSync(migrationsDir).sort()) {
    const file = path.join(migrationsDir, name, "migration.sql");
    if (fs.existsSync(file)) db.exec(fs.readFileSync(file, "utf8"));
  }
  db.close();
  process.env.DATABASE_URL = `file:${dbPath}`;
  return { dir, dbPath, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
