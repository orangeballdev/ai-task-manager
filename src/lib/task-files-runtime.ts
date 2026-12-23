/**
 * Saves a task's `output/` directory into the Files section (File rows), recursing into
 * subfolders. Small text files are kept inline in `File.content`; anything else (video, audio,
 * images, archives, …) is stream-copied onto disk under `getTaskFilesDir()/<taskId>/v<N>/<relpath>`
 * and referenced via `File.diskPath`, so the download route can serve it with HTTP range support
 * instead of loading it into memory.
 *
 * Each successful run is saved as its own version folder (`<Task title>/v1`, `v2`, …, see
 * output-versions.ts) holding the complete set of files, so re-runs never overwrite the output
 * of earlier ones. A big file that hasn't changed since an earlier version isn't copied again:
 * its row points at the bytes already on disk, which stay until no row uses them
 * (sweepOrphanTaskFiles()). A run that didn't finish (failed, cancelled, timed out, interrupted)
 * is saved too, as a *pending* version that the task's next save replaces in place — so retries
 * and resumes don't pile up near-identical copies.
 */
import fs from "fs";
import fsp from "fs/promises";
import path from "path";
import { pipeline } from "stream/promises";
import { getTaskFilesDir, resolveTaskFilePath } from "./task-files";
import { buildVersionManifest } from "./output-manifest";
import {
  outputFolderOfVersion,
  outputTaskFolderName,
  outputVersionFolderName,
  planOutputVersion,
  subtreeRows,
  type OutputFolderRow,
} from "./output-versions";
import { contentTypeFor, keepOutputLocally, formatBytes, parseRemoteOutputs, type RemoteOutputManifest, type StorageOutputMode } from "./storage";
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
  /** Saved instead of what's on disk (the version's manifest.json). */
  content?: string;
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

interface TaskFileRow extends OutputFolderRow {
  size: number | null;
  diskPath: string | null;
}

/** All File rows of a task, as planOutputVersion() and the save below need them. */
async function loadTaskFileRows(prisma: PrismaLike, taskId: string): Promise<TaskFileRow[]> {
  return prisma.file.findMany({
    where: { taskId },
    select: {
      id: true, parentId: true, name: true, isFolder: true, size: true, diskPath: true, protected: true,
      outputPending: true, outputVersion: true, createdAt: true,
    },
  });
}

/** The task's current remote-output manifest (Task.remoteOutputs), or null. */
export async function loadRemoteManifest(prisma: PrismaLike, taskId: string): Promise<RemoteOutputManifest | null> {
  const row = await prisma.task?.findUnique?.({ where: { id: taskId }, select: { remoteOutputs: true } });
  return parseRemoteOutputs(row?.remoteOutputs);
}

/** The version number the task's next publish gets. Remote uploads use it for their prefix. */
export async function nextOutputVersion(prisma: PrismaLike, taskId: string, title: string, remote: RemoteOutputManifest | null): Promise<number> {
  return planOutputVersion(await loadTaskFileRows(prisma, taskId), title, remote).version;
}

/** The text of `<outputDir>/manifest.json`, or null when there is none. */
export async function readManifestText(outputDir: string): Promise<string | null> {
  try {
    return await fsp.readFile(path.join(outputDir, "manifest.json"), "utf8");
  } catch {
    return null;
  }
}

const COMPARE_CHUNK = 1024 * 1024;

/** Whether two files hold the same bytes. Stops at the first difference; throws if either can't be read. */
async function sameBytes(a: string, b: string): Promise<boolean> {
  const fa = await fsp.open(a, "r");
  try {
    const fb = await fsp.open(b, "r");
    try {
      const [ba, bb] = [Buffer.alloc(COMPARE_CHUNK), Buffer.alloc(COMPARE_CHUNK)];
      for (;;) {
        const [ra, rb] = await Promise.all([readFull(fa, ba), readFull(fb, bb)]);
        if (ra !== rb || !ba.subarray(0, ra).equals(bb.subarray(0, rb))) return false;
        if (ra < COMPARE_CHUNK) return true;
      }
    } finally {
      await fb.close();
    }
  } finally {
    await fa.close();
  }
}

async function readFull(handle: fsp.FileHandle, buffer: Buffer): Promise<number> {
  let total = 0;
  while (total < buffer.length) {
    const { bytesRead } = await handle.read(buffer, total, buffer.length - total, null);
    if (bytesRead === 0) break;
    total += bytesRead;
  }
  return total;
}

const MAX_REUSE_CANDIDATES = 8;

/** The diskPath of an earlier version's identical copy of `file`, or null when it has to be copied. */
async function findStoredCopy(rows: TaskFileRow[], file: OutputFile): Promise<string | null> {
  const paths = rows
    .filter((r) => r.diskPath && r.size === file.size)
    .sort((a, b) => Number(b.name === file.name) - Number(a.name === file.name) || b.createdAt.getTime() - a.createdAt.getTime())
    .map((r) => r.diskPath!);
  for (const rel of [...new Set(paths)].slice(0, MAX_REUSE_CANDIDATES)) {
    try {
      const abs = resolveTaskFilePath(rel);
      if ((await fsp.stat(abs)).size !== file.size || !(await sameBytes(file.abs, abs))) continue;
      // While the version it came from is being replaced no row points at these bytes: make
      // them recent, so the orphan sweep's grace period covers the gap.
      const now = new Date();
      await fsp.utimes(abs, now, now);
      return rel;
    } catch { /* gone from disk: copy it */ }
  }
  return null;
}

/**
 * Walks `outputDir` and saves it as the next version of the task's output: `v1` for the first
 * saved run, `v2`, `v3`, … for every later one (re-run, retry, requested changes), each a
 * subfolder of the task's folder in Files → Task outputs. Earlier versions are never touched.
 * A run that leaves nothing to keep locally doesn't create a version.
 *
 * `version` is the number the remote upload of the same run used, so both copies agree.
 *
 * `partial`: the run didn't finish (failed, cancelled, timed out, or interrupted and will be
 * resumed). Its version is marked `outputPending`, and the task's next save — partial or final —
 * replaces that version (same number, files swapped) instead of adding another. A pending
 * version the user protected is left alone.
 */
export async function saveOutputDirToFiles(opts: {
  prisma: PrismaLike;
  taskId: string;
  title: string;
  outputDir: string;
  mode: StorageOutputMode;
  log: StorageLog;
  partial?: boolean;
  version?: number;
}): Promise<{ saved: number; errors: number; folderId: string | null; folderName?: string | null; version?: number; replaced?: boolean }> {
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

  const taskRows = await loadTaskFileRows(prisma, taskId);
  const plan = planOutputVersion(taskRows, title, opts.version === undefined ? await loadRemoteManifest(prisma, taskId) : null);
  const replaces = plan.replacesId ? taskRows.find((r) => r.id === plan.replacesId)! : null;
  // A number that's already taken (by a version saved in the meantime) is never reused.
  const taken = opts.version !== undefined ? outputFolderOfVersion(taskRows, opts.version) : null;
  const version = opts.version !== undefined && (!taken || taken.id === plan.replacesId) ? opts.version : plan.version;

  const manifest = buildVersionManifest({ version, files: found.map((f) => f.rel), existing: await readManifestText(outputDir) });
  if (manifest !== null) {
    const own = files.find((f) => f.rel === "manifest.json");
    const entry: OutputFile = { abs: "", rel: "manifest.json", name: "manifest.json", size: Buffer.byteLength(manifest), content: manifest };
    if (own) files[files.indexOf(own)] = entry;
    else files.push(entry);
  }

  // Unchanged big files keep using the copy an earlier version (or the one being replaced) has.
  const storedCopies = new Map<string, string>();
  for (const file of files) {
    if (file.content !== undefined || isTextFile(file.name, file.size)) continue;
    const rel = await findStoredCopy(taskRows, file);
    if (rel) storedCopies.set(file.rel, rel);
  }

  // The task's folder, with any folders from the older one-per-run layout moved into it.
  let taskFolder: { id: string; name: string };
  if (plan.taskFolderId) {
    // Bumping updatedAt puts the task back at the top of Files → Task outputs.
    taskFolder = await prisma.file.update({ where: { id: plan.taskFolderId }, data: { updatedAt: new Date() } });
  } else {
    taskFolder = await prisma.file.create({ data: { taskId, name: outputTaskFolderName(title), isFolder: true, taskOutput: true } });
  }
  for (const { id, version: v } of plan.adopt) {
    await prisma.file.update({ where: { id }, data: { parentId: taskFolder.id, name: outputVersionFolderName(v), outputVersion: v, taskOutput: false } });
  }
  if (plan.adopt.length > 0) {
    await log(`Moved this task's earlier output into "${taskFolder.name}" as ${plan.adopt.map((a) => outputVersionFolderName(a.version)).join(", ")}.`, "system");
  }

  let staleDiskPaths: string[] = [];
  let keptRows = taskRows;
  if (replaces) {
    const gone = subtreeRows(taskRows, replaces.id);
    const goneIds = new Set(gone.map((r) => r.id));
    keptRows = taskRows.filter((r) => !goneIds.has(r.id));
    staleDiskPaths = gone.map((r) => r.diskPath).filter((p): p is string => Boolean(p));
    // The folder takes its contents with it (cascade); the bytes on disk are dealt with below,
    // after the new copies are written, since some are still used.
    await prisma.file.deleteMany({ where: { id: replaces.id } });
    await log(`Replacing the output saved from the earlier unfinished run${version > 1 ? ` (version ${version})` : ""} with this run's.`, "system");
  } else if (version > 1) {
    await log(`Saving this run's output as version ${version} (earlier versions are kept in Files).`, "system");
  }
  const versionFolder = await prisma.file.create({
    data: { taskId, parentId: taskFolder.id, name: outputVersionFolderName(version), isFolder: true, outputVersion: version, outputPending: partial },
  });

  // Never write into bytes a row (or an unchanged file of this very save) still points at.
  const usedDiskPaths = new Set([...keptRows.map((r) => r.diskPath).filter((p): p is string => Boolean(p)), ...storedCopies.values()]);
  let diskPrefix = `${taskId}/v${version}`;
  for (let i = 2; [...usedDiskPaths].some((p) => p.startsWith(`${diskPrefix}/`)); i++) diskPrefix = `${taskId}/v${version}-${i}`;

  // Subfolder rows, created on demand and keyed by their path relative to output/.
  const folderIds = new Map<string, string>([["", versionFolder.id]]);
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
  for (const file of files) {
    try {
      const slash = file.rel.lastIndexOf("/");
      const parentId = await folderFor(slash === -1 ? "" : file.rel.slice(0, slash));
      const mimeType = contentTypeFor(file.name);
      const storedCopy = storedCopies.get(file.rel);
      if (file.content !== undefined || isTextFile(file.name, file.size)) {
        const content = file.content ?? await fsp.readFile(file.abs, "utf8");
        await prisma.file.create({ data: { taskId, parentId, name: file.name, content, mimeType, size: file.size } });
      } else {
        const destRel = storedCopy ?? `${diskPrefix}/${file.rel}`;
        if (!storedCopy) {
          const destAbs = resolveTaskFilePath(destRel);
          await fsp.mkdir(path.dirname(destAbs), { recursive: true });
          await pipeline(fs.createReadStream(file.abs), fs.createWriteStream(destAbs));
        }
        await prisma.file.create({ data: { taskId, parentId, name: file.name, diskPath: destRel, mimeType, size: file.size } });
        usedDiskPaths.add(destRel);
      }
      saved++;
      await log(`Saved file: ${file.rel} (${formatBytes(file.size)}${storedCopy ? ", unchanged" : ""})`, "system");
    } catch (err) {
      errors++;
      await log(`Failed to save file ${file.rel}: ${err instanceof Error ? err.message : String(err)}`, "error");
    }
  }

  // On-disk copies from the replaced version that nothing uses any more.
  for (const rel of new Set(staleDiskPaths)) {
    if (usedDiskPaths.has(rel)) continue;
    try { await fsp.unlink(resolveTaskFilePath(rel)); } catch { /* already gone */ }
  }

  return {
    saved,
    errors,
    folderId: versionFolder.id,
    folderName: `${taskFolder.name}/${versionFolder.name}`,
    version,
    ...(replaces ? { replaced: true } : {}),
  };
}

export { getTaskFilesDir };
