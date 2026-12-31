import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { BACKUP_INTERVAL_MS as DAY, KEEP_DAILY, KEEP_WEEKLY, backupFileName, backupTime, backupsToDelete, isBackupDue } from "../db-backup";
import { backupDatabaseIfDue, backupDir } from "../db-backup-runtime";

const NOW = new Date("2026-12-31T13:00:00Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * DAY);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ctm-backup-"));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

test("names carry the time, and other files are ignored", () => {
  assert.equal(backupTime(backupFileName(NOW)), NOW.getTime());
  assert.equal(backupTime("dev.db"), null);
  assert.deepEqual(backupsToDelete(Array(20).fill("notes.txt")), []);
});

test("a backup is due once a day", () => {
  assert.equal(isBackupDue([], NOW.getTime()), true);
  assert.equal(isBackupDue([backupFileName(daysAgo(0.9))], NOW.getTime()), false);
  assert.equal(isBackupDue([backupFileName(daysAgo(1))], NOW.getTime()), true);
  assert.equal(isBackupDue([backupFileName(daysAgo(-30))], NOW.getTime()), true, "a wrong clock doesn't stop backups");
});

test("run daily for 100 days, the last week and about a month of weekly copies remain", () => {
  let kept: string[] = [];
  for (let d = 100; d >= 0; d--) {
    kept.push(backupFileName(daysAgo(d)));
    const drop = new Set(backupsToDelete(kept));
    kept = kept.filter((n) => !drop.has(n));
  }
  assert.equal(kept.length, KEEP_DAILY + KEEP_WEEKLY);
  const ages = kept.map((n) => (NOW.getTime() - backupTime(n)!) / DAY).sort((a, b) => a - b);
  assert.deepEqual(ages.slice(0, KEEP_DAILY), [0, 1, 2, 3, 4, 5, 6]);
  assert.ok(ages.at(-1)! >= 21, `oldest is ${ages.at(-1)} days`);
});

test("backs up a database in use, including changes still in the write log", async () => {
  const dbPath = path.join(dir, "live.db");
  const live = new Database(dbPath);
  live.pragma("journal_mode = WAL");
  live.exec("CREATE TABLE Task (id TEXT); INSERT INTO Task VALUES ('a'), ('b')");
  const file = await backupDatabaseIfDue(dbPath, NOW);
  assert.ok(file);
  live.exec("DELETE FROM Task");
  live.close();
  const copy = new Database(file, { readonly: true });
  assert.equal(copy.prepare("SELECT count(*) FROM Task").pluck().get(), 2);
  copy.close();
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(await backupDatabaseIfDue(dbPath, NOW), null, "not twice a day");
  assert.deepEqual(fs.readdirSync(backupDir(dbPath)), [path.basename(file)]);
});

test("a failed backup leaves no partial file and keeps the old ones", async () => {
  const dbPath = path.join(dir, "broken", "live.db");
  const old = Array.from({ length: 12 }, (_, i) => backupFileName(daysAgo(i + 2)));
  fs.mkdirSync(backupDir(dbPath), { recursive: true });
  for (const n of old) fs.writeFileSync(path.join(backupDir(dbPath), n), "x");
  fs.writeFileSync(dbPath, "not a database, but long enough to be read as one".repeat(50));
  await assert.rejects(backupDatabaseIfDue(dbPath, NOW));
  assert.deepEqual(fs.readdirSync(backupDir(dbPath)).sort(), [...old].sort());
});
