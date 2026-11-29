// I/O half of the design → coding hand-off (pure rules in ./design-handoff.ts): listing a
// task's output files from the Files section and copying them into another task's workspace.
import fs from "fs";
import path from "path";
import { pipeline } from "stream/promises";
import { resolveTaskFilePath } from "./task-files";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Db = any;

interface FileRow {
  id: string;
  name: string;
  parentId: string | null;
  isFolder: boolean;
  content: string | null;
  blob: Uint8Array | null;
  diskPath: string | null;
}

/** A task's output files as paths relative to its top-level output folder. */
export async function listTaskOutputFiles(db: Db, taskId: string): Promise<{ path: string; row: FileRow }[]> {
  const rows: FileRow[] = await db.file.findMany({
    where: { taskId },
    select: { id: true, name: true, parentId: true, isFolder: true, content: true, blob: true, diskPath: true },
    orderBy: { createdAt: "asc" },
  });
  const byId = new Map(rows.map((r) => [r.id, r]));
  const roots = rows.filter((r) => r.parentId === null);
  // A task's outputs sit inside a folder named after the task, one per saved run ("Title",
  // "Title (v2)", …): hand off only the latest run's, with that wrapper stripped.
  const wrapper = roots.length > 0 && roots.every((r) => r.isFolder) ? roots[roots.length - 1].id : null;
  const rel = (r: FileRow): string | null => {
    const parts: string[] = [r.name];
    let p = r.parentId;
    while (p) {
      if (p === wrapper) break;
      const parent = byId.get(p);
      if (!parent) return null;
      // Inside an earlier version's folder: not part of the hand-off.
      if (wrapper && parent.parentId === null) return null;
      parts.unshift(parent.name);
      p = parent.parentId;
    }
    const joined = parts.join("/");
    return joined.split("/").some((s) => s === ".." || s === "") ? null : joined;
  };
  return rows
    .filter((r) => !r.isFolder)
    .map((r) => ({ path: rel(r), row: r }))
    .filter((x): x is { path: string; row: FileRow } => Boolean(x.path));
}

/**
 * Copies `sourceTaskId`'s output files into `destDir` (streamed for on-disk files). Skips
 * files already present so a retry doesn't redo the copy. Returns the paths written.
 */
export async function materializeSourceTaskFiles(db: Db, sourceTaskId: string, destDir: string): Promise<string[]> {
  const files = await listTaskOutputFiles(db, sourceTaskId);
  const written: string[] = [];
  for (const { path: rel, row } of files) {
    const dest = path.join(destDir, rel);
    if (!dest.startsWith(path.resolve(destDir) + path.sep)) continue;
    if (fs.existsSync(dest)) continue;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (row.diskPath) {
      await pipeline(fs.createReadStream(resolveTaskFilePath(row.diskPath)), fs.createWriteStream(dest));
    } else if (row.blob) {
      fs.writeFileSync(dest, Buffer.from(row.blob));
    } else {
      fs.writeFileSync(dest, row.content ?? "", "utf8");
    }
    written.push(rel);
  }
  return written;
}
