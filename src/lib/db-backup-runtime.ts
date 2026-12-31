import Database from "better-sqlite3";
import fs from "fs";
import path from "path";
import { backupFileName, backupsToDelete, isBackupDue } from "./db-backup";

/** `backups/` next to the database, so in Docker it is on the data volume. */
export function backupDir(dbPath: string): string {
  return path.join(path.dirname(dbPath), "backups");
}

/**
 * Takes a backup if the last one is a day old, then removes the ones past the limits. Returns the
 * new file's path, or null when none was due. Old backups go only once the new one has passed its
 * check, so failing backups never eat into the good ones.
 */
export async function backupDatabaseIfDue(dbPath: string, now: Date = new Date()): Promise<string | null> {
  const dir = backupDir(dbPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!isBackupDue(fs.readdirSync(dir), now.getTime())) return null;

  const file = path.join(dir, backupFileName(now));
  const partial = `${file}.${process.pid}.partial`;
  try {
    // Holds credentials: readable by this user only, from the first byte.
    fs.closeSync(fs.openSync(partial, "w", 0o600));
    const source = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      await source.backup(partial);
    } finally {
      source.close();
    }
    const copy = new Database(partial);
    try {
      // One self-contained file: without this, opening the copy would leave -wal and -shm files.
      copy.pragma("journal_mode = DELETE");
      const result = copy.pragma("quick_check", { simple: true });
      if (result !== "ok") throw new Error(`the copy failed its check: ${String(result)}`);
    } finally {
      copy.close();
    }
    fs.renameSync(partial, file);
  } finally {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) fs.rmSync(partial + suffix, { force: true });
  }
  for (const name of backupsToDelete(fs.readdirSync(dir))) fs.rmSync(path.join(dir, name), { force: true });
  return file;
}
