// I/O half of the design → coding hand-off (pure rules in ./design-handoff.ts): listing a
// task's output files from the Files section and copying them into another task's workspace.
import fs from "fs";
import path from "path";
import { pipeline } from "stream/promises";
import { latestOutputFolder, subtreeRows } from "./output-versions";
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
  createdAt: Date;
  outputVersion: number | null;
}

/**
 * A task's output files as paths relative to its output folder: the latest version's only (each
 * version is a complete set). Files saved outside any folder are returned under their own names.
 */
export async function listTaskOutputFiles(db: Db, taskId: string): Promise<{ path: string; row: FileRow }[]> {
  const rows: FileRow[] = await db.file.findMany({
    where: { taskId },
    select: { id: true, name: true, parentId: true, isFolder: true, content: true, blob: true, diskPath: true, createdAt: true, outputVersion: true },
    orderBy: { createdAt: "asc" },
  });
  const byId = new Map(rows.map((r) => [r.id, r]));
  const looseFiles = rows.some((r) => r.parentId === null && !r.isFolder);
  const root = looseFiles ? null : latestOutputFolder(rows);
  if (!root && !looseFiles) return [];
  const out: { path: string; row: FileRow }[] = [];
  for (const row of root ? subtreeRows(rows, root.id) : rows) {
    if (row.isFolder) continue;
    const parts = [row.name];
    for (let p = row.parentId; p && p !== root?.id; p = byId.get(p)?.parentId ?? null) parts.unshift(byId.get(p)?.name ?? "");
    if (parts.every((s) => s && s !== "..")) out.push({ path: parts.join("/"), row });
  }
  return out;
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
