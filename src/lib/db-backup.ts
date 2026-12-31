/** Automatic database backups: file names, when one is due and which to keep. I/O in db-backup-runtime.ts. */

export const BACKUP_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const KEEP_DAILY = 7;
export const KEEP_WEEKLY = 4;

const NAME = /^task-manager-(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})-(\d{2})\.db$/;

export function backupFileName(at: Date): string {
  return `task-manager-${at.toISOString().slice(0, 19).replace("T", "_").replace(/:/g, "-")}.db`;
}

/** When a backup was taken, or null for any other file (which is never touched). */
export function backupTime(name: string): number | null {
  const m = NAME.exec(name);
  if (!m) return null;
  const t = Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}Z`);
  return Number.isNaN(t) ? null : t;
}

function newestFirst(names: readonly string[]): { name: string; at: number }[] {
  return names
    .flatMap((name) => { const at = backupTime(name); return at === null ? [] : [{ name, at }]; })
    .sort((a, b) => b.at - a.at);
}

export function isBackupDue(names: readonly string[], now: number): boolean {
  const newest = newestFirst(names)[0];
  // A date in the future (the clock was wrong) must not stop backups until it passes.
  return !newest || newest.at > now || now - newest.at >= BACKUP_INTERVAL_MS;
}

/** Keeps the newest KEEP_DAILY, then the newest of each earlier 7-day block, KEEP_WEEKLY of them. */
export function backupsToDelete(names: readonly string[]): string[] {
  const all = newestFirst(names);
  const weeks = new Set<number>();
  return all.slice(KEEP_DAILY).filter(({ at }) => {
    const week = Math.floor(at / (7 * BACKUP_INTERVAL_MS));
    if (weeks.has(week) || weeks.size >= KEEP_WEEKLY) return true;
    weeks.add(week);
    return false;
  }).map((b) => b.name);
}
