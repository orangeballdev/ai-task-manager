/**
 * Saves a task's `output/` directory into the Files section (File rows), recursing into
 * subfolders. Small text files are kept inline in `File.content` as before; anything else
 * (video, audio, images, archives, …) is stream-copied onto disk under
 * `getTaskFilesDir()/<taskId>/<relpath>` and referenced via `File.diskPath`, so the download
 * route can serve it with HTTP range support instead of loading it into memory.
 *
 * Each successful run is saved as its own version folder, so re-runs never overwrite the
 * output of earlier ones (see saveOutputDirToFiles()). A run that didn't finish (failed,
 * cancelled, timed out, interrupted) is saved too, as a *pending* version that the task's next
 * save replaces in place — so retries and resumes don't pile up near-identical copies.
 */
import fs from "fs";
import fsp from "fs/promises";
import path from "path";
import { pipeline } from "stream/promises";
import { getTaskFilesDir, resolveTaskFilePath } from "./task-files";
import { nextOutputVersion, outputVersionFolderName } from "./output-type";
import { contentTypeFor, keepOutputLocally, formatBytes, type StorageOutputMode } from "./storage";
import type { StorageLog } from "./storage-runtime";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type PrismaLike = any;

const TEXT_MAX_BYTES = 2 * 1024 * 1024;
const TEXT_EXTENSIONS = new Set([
  "md", "txt", "csv", "json", "html", "htm", "xml", "srt", "vtt", "svg",
  "js", "jsx", "ts", "tsx", "css", "scss", "yaml", "yml", "fcpxml", "edl",
  "log", "ini", "toml", "sh", "py", "rb", "go", "rs", "java", "c", "cpp", "h",
]);

function isTextFile(name: string, size: number): boolean {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  return size <= TEXT_MAX_BYTES && TEXT_EXTENSIONS.has(ext);
}

async function findOrCreateFolder(prisma: PrismaLike, taskId: string, parentId: string, name: string) {
  const existing = await prisma.file.findFirst({ where: { taskId, parentId, name, isFolder: true } });
  if (existing) return existing;
  return prisma.file.create({ data: { taskId, parentId, name, isFolder: true } });
}

interface OutputFile {
  abs: string;
  /** Path relative to output/, with "/" separators. */
  rel: string;
  name: string;
  size: number;
}

/** Every non-hidden file under `dirAbs`, recursively. */
async function collectOutputFiles(dirAbs: string, relBase: string, out: OutputFile[], log: StorageLog): Promise<number> {
  let errors = 0;
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(dirAbs, { withFileTypes: true });
  } catch (err) {
    await log(`Failed to read output directory ${relBase || "."}: ${err instanceof Error ? err.message : String(err)}`, "error");
    return 1;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const abs = path.join(dirAbs, entry.name);
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      errors += await collectOutputFiles(abs, rel, out, log);
      continue;
    }
    if (!entry.isFile()) continue;
    try {
      const stat = await fsp.stat(abs);
      out.push({ abs, rel, name: entry.name, size: stat.size });
    } catch (err) {
      errors++;
      await log(`Failed to read file ${rel}: ${err instanceof Error ? err.message : String(err)}`, "error");
    }
  }
  return errors;
}

interface TaskFileRow {
  id: string;
  parentId: string | null;
  name: string;
  isFolder: boolean;
  diskPath: string | null;
  protected: boolean;
  outputPending?: boolean;
  createdAt?: Date;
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

/** The version number a top-level output folder's name stands for ("Title" = 1, "Title (v3)" = 3). */
function versionOfFolderName(name: string): number {
  const m = /\(v(\d+)\)$/.exec(name.trim());
  return m ? Number(m[1]) : 1;
}

/**
 * Walks `outputDir` and saves it as a new version of the task's output: the first saved run
 * goes into a folder named after the task, every later run (re-run, retry, requested changes)
 * into "<title> (v2)", "(v3)", … beside it, so earlier output is never overwritten. On-disk
 * copies are kept apart the same way (`<taskId>/v<N>/…` from v2 on). A run that leaves
 * nothing to keep locally doesn't create a version.
 *
 * `partial`: the run didn't finish (failed, cancelled, timed out, or interrupted and will be
 * resumed). Its folder is marked `outputPending`, and the task's next save — partial or final —
 * replaces that folder in place (same name and version, files swapped) instead of adding
 * another version. A pending folder the user protected is left alone.
 */
export async function saveOutputDirToFiles(opts: {
  prisma: PrismaLike;
  taskId: string;
  title: string;
  outputDir: string;
  mode: StorageOutputMode;
  log: StorageLog;
  partial?: boolean;
}): Promise<{ saved: number; errors: number; folderId: string | null; folderName?: string | null; replaced?: boolean }> {
  const { prisma, taskId, title, outputDir, mode, log } = opts;
  const partial = Boolean(opts.partial);

  if (!fs.existsSync(outputDir)) {
    // An unfinished run often never got as far as writing anything — not worth a log line.
    if (!partial) await log("Output directory not found, no files were produced.", "system");
    return { saved: 0, errors: 0, folderId: null };
  }

  const found: OutputFile[] = [];
  let errors = await collectOutputFiles(outputDir, "", found, log);
  const files = found.filter((f) => keepOutputLocally(mode, f.name, f.size));
  if (files.length === 0) {
    if (found.length === 0 && errors === 0 && !partial) await log("No output files found in output/ directory.", "system");
    return { saved: 0, errors, folderId: null };
  }

  const taskRows: TaskFileRow[] = await prisma.file.findMany({
    where: { taskId },
    select: { id: true, parentId: true, name: true, isFolder: true, diskPath: true, protected: true, outputPending: true, createdAt: true },
  });
  const topFolders = taskRows.filter((r) => r.isFolder && r.parentId === null);
  // The most recent pending (unfinished-run) folder, unless anything in it is protected.
  const pending = topFolders
    .filter((r) => r.outputPending)
    .sort((a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0))
    .find((r) => !subtreeRows(taskRows, r.id).some((row) => row.protected));

  let version: number;
  let staleDiskPaths: string[] = [];
  if (pending) {
    version = versionOfFolderName(pending.name);
    staleDiskPaths = subtreeRows(taskRows, pending.id).map((r) => r.diskPath).filter((p): p is string => Boolean(p));
    // The folder takes its contents with it (cascade); the bytes on disk are dealt with below,
    // after the new copies are written, since they may live at the very same paths.
    await prisma.file.deleteMany({ where: { id: pending.id } });
  } else {
    version = nextOutputVersion(topFolders.map((f) => f.name));
  }
  const rootFolder = await prisma.file.create({
    data: { taskId, name: outputVersionFolderName(title, version), isFolder: true, taskOutput: true, outputPending: partial },
  });
  const diskPrefix = version <= 1 ? taskId : `${taskId}/v${version}`;
  if (pending) {
    await log(`Replacing the output saved from the earlier unfinished run${version > 1 ? ` (version ${version})` : ""} with this run's.`, "system");
  } else if (version > 1) {
    await log(`Saving this run's output as version ${version} (earlier versions are kept in Files).`, "system");
  }

  // Subfolder rows, created on demand and keyed by their path relative to output/.
  const folderIds = new Map<string, string>([["", rootFolder.id]]);
  async function folderFor(relDir: string): Promise<string> {
    const known = folderIds.get(relDir);
    if (known) return known;
    const slash = relDir.lastIndexOf("/");
    const parentId = await folderFor(slash === -1 ? "" : relDir.slice(0, slash));
    const folder = await findOrCreateFolder(prisma, taskId, parentId, relDir.slice(slash + 1));
    folderIds.set(relDir, folder.id);
    return folder.id;
  }

  let saved = 0;
  const writtenDiskPaths = new Set<string>();
  for (const file of files) {
    try {
      const slash = file.rel.lastIndexOf("/");
      const parentId = await folderFor(slash === -1 ? "" : file.rel.slice(0, slash));
      const mimeType = contentTypeFor(file.name);
      if (isTextFile(file.name, file.size)) {
        const content = await fsp.readFile(file.abs, "utf8");
        await prisma.file.create({ data: { taskId, parentId, name: file.name, content, mimeType, size: file.size } });
      } else {
        const destRel = `${diskPrefix}/${file.rel}`;
        const destAbs = resolveTaskFilePath(destRel);
        await fsp.mkdir(path.dirname(destAbs), { recursive: true });
        await pipeline(fs.createReadStream(file.abs), fs.createWriteStream(destAbs));
        await prisma.file.create({ data: { taskId, parentId, name: file.name, diskPath: destRel, mimeType, size: file.size } });
        writtenDiskPaths.add(destRel);
      }
      saved++;
      await log(`Saved file: ${file.rel} (${formatBytes(file.size)})`, "system");
    } catch (err) {
      errors++;
      await log(`Failed to save file ${file.rel}: ${err instanceof Error ? err.message : String(err)}`, "error");
    }
  }

  // On-disk copies from the replaced pending folder that this save didn't overwrite.
  for (const rel of staleDiskPaths) {
    if (writtenDiskPaths.has(rel)) continue;
    try { await fsp.unlink(resolveTaskFilePath(rel)); } catch { /* already gone */ }
  }

  return { saved, errors, folderId: rootFolder.id, folderName: rootFolder.name, ...(pending ? { replaced: true } : {}) };
}

export { getTaskFilesDir };
