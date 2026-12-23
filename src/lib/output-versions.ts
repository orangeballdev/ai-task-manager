/**
 * How a task's saved outputs are laid out in Files, one folder per task with a subfolder per
 * version (pure, unit-tested):
 *
 *   Task outputs/<Task title>/v1/…   the first saved run (also when the task is never revised)
 *   Task outputs/<Task title>/v2/…   the next one: the complete set of files as of that run
 *
 * A version folder is a File row with `outputVersion` set, so finding the latest one never
 * depends on what a folder happens to be called: the user can rename it, and an agent's own
 * `v1/` subfolder isn't mistaken for a version.
 *
 * Before this layout each run had its own top-level folder ("Title", "Title (v2)", …), with no
 * `outputVersion`. Those stay where they are and are still read. Only when such a task saves
 * output again are they moved, contents and ids untouched, into the task's folder as v1, v2, …
 * (planOutputVersion()), so the task doesn't end up with folders in both layouts.
 */

/** As much of a File row as the version rules need. */
export interface OutputFolderRow {
  id: string;
  parentId: string | null;
  name: string;
  isFolder: boolean;
  createdAt: Date;
  /** Set on version folders only. */
  outputVersion?: number | null;
  /** Saved from a run that didn't finish; the next save replaces it. */
  outputPending?: boolean;
  protected?: boolean;
}

/** Name of the folder holding all of a task's saved versions. */
export function outputTaskFolderName(title: string): string {
  return title.trim().slice(0, 100).trim() || "Output";
}

export function outputVersionFolderName(version: number): string {
  return `v${version}`;
}

/** The version an old-layout folder name stands for ("Title" = 1, "Title (v3)" = 3), and its title part. */
function parseLegacyFolderName(name: string): { base: string; version: number } {
  const m = /^(.*?)\s*\(v(\d+)\)$/.exec(name.trim());
  return m ? { base: m[1], version: Number(m[2]) } : { base: name.trim(), version: 1 };
}

/** `rootId` and every row under it, from a flat list of the task's File rows. */
export function subtreeRows<T extends { id: string; parentId: string | null }>(rows: T[], rootId: string): T[] {
  const children = new Map<string, T[]>();
  for (const r of rows) {
    if (!r.parentId) continue;
    const list = children.get(r.parentId);
    if (list) list.push(r);
    else children.set(r.parentId, [r]);
  }
  const out: T[] = [];
  const root = rows.find((r) => r.id === rootId);
  if (!root) return out;
  const queue = [root];
  const seen = new Set<string>();
  while (queue.length > 0) {
    const r = queue.shift()!;
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    out.push(r);
    queue.push(...(children.get(r.id) ?? []));
  }
  return out;
}

function isVersionFolder(r: OutputFolderRow): boolean {
  return r.isFolder && typeof r.outputVersion === "number";
}

const byCreated = (a: OutputFolderRow, b: OutputFolderRow) => a.createdAt.getTime() - b.createdAt.getTime();

/** The highest version folder, newest first on a tie. */
function highestVersion<T extends OutputFolderRow>(rows: T[]): T | null {
  return rows
    .filter(isVersionFolder)
    .reduce<T | null>((best, r) => (!best || r.outputVersion! > best.outputVersion! || (r.outputVersion === best.outputVersion && byCreated(r, best) > 0) ? r : best), null);
}

/** The folder holding a task's latest saved output: its highest version, or its newest old-layout folder. */
export function latestOutputFolder<T extends OutputFolderRow>(rows: T[]): T | null {
  return highestVersion(rows)
    ?? rows.filter((r) => r.isFolder && r.parentId === null).reduce<T | null>((best, r) => (!best || byCreated(r, best) > 0 ? r : best), null);
}

/** The folder of one particular version, or null. */
export function outputFolderOfVersion<T extends OutputFolderRow>(rows: T[], version: number): T | null {
  return highestVersion(rows.filter((r) => r.outputVersion === version));
}

/** An output folder as shown to people: "Task title/v2", or just its name in the old layout. */
export function outputFolderLabel(rows: OutputFolderRow[], folder: OutputFolderRow): string {
  const parent = isVersionFolder(folder) && folder.parentId ? rows.find((r) => r.id === folder.parentId) : undefined;
  return parent ? `${parent.name}/${folder.name}` : folder.name;
}

export interface OutputVersionPlan {
  /** The version this save (or upload) writes. */
  version: number;
  /** The unfinished run's folder it replaces, if any. */
  replacesId: string | null;
  /** The task's folder, when it already has one in this layout. */
  taskFolderId: string | null;
  /** Old-layout folders to move into the task's folder first, as these versions. */
  adopt: { id: string; version: number }[];
}

/**
 * Where a task's next save goes. An unfinished run's version is replaced (same number); anything
 * else gets a new number, one past the highest in Files or remote storage, so a number is never
 * reused while a later version exists.
 *
 * `remote` is the task's current remote manifest (null when it has none).
 */
export function planOutputVersion(
  rows: OutputFolderRow[],
  title: string,
  remote: { version?: number; pending?: boolean } | null = null,
): OutputVersionPlan {
  const parents = new Set(rows.map((r) => r.parentId));
  const versionParents = new Set(rows.filter(isVersionFolder).map((r) => r.parentId));
  const top = rows.filter((r) => r.isFolder && r.parentId === null && !isVersionFolder(r)).sort(byCreated);
  // Holds versions, or held some that have since been deleted.
  const isTaskFolder = (r: OutputFolderRow) => versionParents.has(r.id) || !parents.has(r.id);
  const taskFolderId = top.filter(isTaskFolder).pop()?.id ?? null;

  let last = 0;
  const legacy = top.filter((r) => !isTaskFolder(r)).map((row) => {
    last = Math.max(last + 1, parseLegacyFolderName(row.name).version);
    return { row, version: last };
  });

  const newest = highestVersion(rows);
  const newestLegacy = legacy[legacy.length - 1];
  const current = newest && (!newestLegacy || newest.outputVersion! >= newestLegacy.version)
    ? { row: newest, version: newest.outputVersion! }
    : newestLegacy ?? null;
  const saved = current?.version ?? 0;

  // Only the latest version can be the unfinished one, and a protected one is never replaced.
  const parent = current?.row.parentId ? rows.find((r) => r.id === current.row.parentId) : undefined;
  const replaces = current?.row.outputPending && !parent?.protected && !subtreeRows(rows, current.row.id).some((r) => r.protected)
    ? current
    : null;

  const uploaded = remote ? remote.version ?? Math.max(saved, 1) : 0;
  const version = replaces ? replaces.version
    : remote?.pending && uploaded > saved ? uploaded
    : Math.max(saved, uploaded) + 1;

  // A folder the user gave another name keeps it, and stays where it is.
  const base = outputTaskFolderName(title);
  const adopt = newest ? [] : legacy
    .filter(({ row }) => row.id !== replaces?.row.id && parseLegacyFolderName(row.name).base === base)
    .map(({ row, version: v }) => ({ id: row.id, version: v }));

  return { version, replacesId: replaces?.row.id ?? null, taskFolderId, adopt };
}

/**
 * Which copies of a task's output are its latest version, when Files and remote storage hold
 * different ones: a run whose files all went to the bucket saves nothing in Files, and a task
 * switched back to local output leaves its old upload behind. The older copy is left out, so a
 * path never resolves to an earlier version's file. With either number unknown, both count.
 */
export function currentOutputCopies(savedVersion: number | null | undefined, remoteVersion: number | null | undefined): { saved: boolean; remote: boolean } {
  if (typeof savedVersion !== "number" || typeof remoteVersion !== "number") return { saved: true, remote: true };
  return { saved: savedVersion >= remoteVersion, remote: remoteVersion >= savedVersion };
}

/** "v2/cuts/promo.mp4" → version 2, "cuts/promo.mp4"; null when the path doesn't start with a version. */
export function splitVersionPath(path: string): { version: number; path: string } | null {
  const m = /^v([1-9]\d*)\/(.+)$/.exec(path);
  return m ? { version: Number(m[1]), path: m[2] } : null;
}
