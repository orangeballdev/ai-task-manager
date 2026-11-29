/**
 * Saves a task's `output/` directory into the Files section (File rows), recursing into
 * subfolders. Small text files are kept inline in `File.content` as before; anything else
 * (video, audio, images, archives, …) is stream-copied onto disk under
 * `getTaskFilesDir()/<taskId>/<relpath>` and referenced via `File.diskPath`, so the download
 * route can serve it with HTTP range support instead of loading it into memory.
 *
 * Each successful run is saved as its own version folder, so re-runs never overwrite the
 * output of earlier ones (see saveOutputDirToFiles()).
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

/**
 * Walks `outputDir` and saves it as a new version of the task's output: the first saved run
 * goes into a folder named after the task, every later run (re-run, retry, requested changes)
 * into "<title> (v2)", "(v3)", … beside it, so earlier output is never overwritten. On-disk
 * copies are kept apart the same way (`<taskId>/v<N>/…` from v2 on). A run that leaves
 * nothing to keep locally doesn't create a version.
 */
export async function saveOutputDirToFiles(opts: {
  prisma: PrismaLike;
  taskId: string;
  title: string;
  outputDir: string;
  mode: StorageOutputMode;
  log: StorageLog;
}): Promise<{ saved: number; errors: number; folderId: string | null }> {
  const { prisma, taskId, title, outputDir, mode, log } = opts;

  if (!fs.existsSync(outputDir)) {
    await log("Output directory not found, no files were produced.", "system");
    return { saved: 0, errors: 0, folderId: null };
  }

  const found: OutputFile[] = [];
  let errors = await collectOutputFiles(outputDir, "", found, log);
  const files = found.filter((f) => keepOutputLocally(mode, f.name, f.size));
  if (files.length === 0) {
    if (found.length === 0 && errors === 0) await log("No output files found in output/ directory.", "system");
    return { saved: 0, errors, folderId: null };
  }

  const previous: { name: string }[] = await prisma.file.findMany({
    where: { taskId, isFolder: true, parentId: null },
    select: { name: true },
  });
  const version = nextOutputVersion(previous.map((f) => f.name));
  const rootFolder = await prisma.file.create({
    data: { taskId, name: outputVersionFolderName(title, version), isFolder: true, taskOutput: true },
  });
  const diskPrefix = version <= 1 ? taskId : `${taskId}/v${version}`;
  if (version > 1) await log(`Saving this run's output as version ${version} (earlier versions are kept in Files).`, "system");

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
      }
      saved++;
      await log(`Saved file: ${file.rel} (${formatBytes(file.size)})`, "system");
    } catch (err) {
      errors++;
      await log(`Failed to save file ${file.rel}: ${err instanceof Error ? err.message : String(err)}`, "error");
    }
  }

  return { saved, errors, folderId: rootFolder.id };
}

export { getTaskFilesDir };
