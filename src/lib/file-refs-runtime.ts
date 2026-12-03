// Worker half of Files references (src/lib/file-refs.ts):
// - stageReferencedFiles() copies the Files-section files a task's description or context
//   mentions (`files/…` from "Copy relative path", or the same path without the prefix) into the
//   task's workspace under `files/…`, and writes `.files-index.txt` listing every user file;
// - startFileRequestWatcher() serves `.file-requests.json` while the agent runs, so it can fetch
//   a file the task only mentioned in passing instead of reporting it missing.
import fs from "fs";
import path from "path";
import { resolveTaskFilePath } from "./task-files";
import { recordFileAccess } from "./file-access";
import {
  FILES_INDEX_FILE,
  FILES_REF_DIR,
  FILE_REQUESTS_FILE,
  FILE_REQUESTS_RESULT_FILE,
  MAX_REFERENCED_FILES,
  buildFilesIndex,
  findFileReferences,
  isSafeRefPath,
  parseFileRequests,
  resolveFileRequest,
  type FileReference,
  type FileTreeRow,
  type StagedFile,
} from "./file-refs";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the worker's telemetry-wrapped client
type PrismaLike = any;

export interface StagedReferencedFiles {
  files: StagedFile[];
  skipped: string[];
  /** Files listed in `.files-index.txt` (0 = the user has no Files; no index written). */
  indexed: number;
}

type IndexedRow = FileTreeRow & { size: number | null };

async function loadFileRows(prisma: PrismaLike): Promise<IndexedRow[]> {
  return prisma.file.findMany({ select: { id: true, name: true, parentId: true, isFolder: true, size: true } });
}

/** Copies the given references (folders recursively) into the workspace at their `files/…` paths. */
async function copyReferences(
  prisma: PrismaLike,
  workspacePath: string,
  refs: FileReference[],
  rows: FileTreeRow[],
): Promise<{ files: StagedFile[]; skipped: string[] }> {
  const result: { files: StagedFile[]; skipped: string[] } = { files: [], skipped: [] };
  const children = new Map<string, FileTreeRow[]>();
  for (const row of rows) {
    if (!row.parentId) continue;
    const list = children.get(row.parentId) ?? [];
    list.push(row);
    children.set(row.parentId, list);
  }

  // Expand folders into their files, keeping each file's path relative to the workspace.
  const targets: { id: string; path: string; mentioned?: string }[] = [];
  const expand = (id: string, refPath: string, isFolder: boolean, mentioned: string | undefined, depth: number) => {
    if (targets.length >= MAX_REFERENCED_FILES || depth > 64) return;
    if (!isFolder) {
      targets.push({ id, path: refPath, mentioned });
      return;
    }
    for (const child of children.get(id) ?? []) {
      expand(child.id, `${refPath}/${child.name}`, child.isFolder, mentioned ? `${mentioned}/${child.name}` : undefined, depth + 1);
    }
  };
  for (const ref of refs) expand(ref.id, ref.path, ref.isFolder, ref.mentioned, 0);

  const root = path.resolve(workspacePath, FILES_REF_DIR);
  const accessed: string[] = [];
  for (const target of targets) {
    if (!isSafeRefPath(target.path)) {
      result.skipped.push(target.path);
      continue;
    }
    const dest = path.resolve(workspacePath, target.path);
    if (!dest.startsWith(root + path.sep)) {
      result.skipped.push(target.path);
      continue;
    }
    try {
      const file = await prisma.file.findUnique({
        where: { id: target.id },
        select: { content: true, blob: true, diskPath: true },
      });
      if (!file) continue;
      await fs.promises.mkdir(path.dirname(dest), { recursive: true });
      if (file.diskPath) {
        await fs.promises.copyFile(resolveTaskFilePath(file.diskPath), dest);
      } else {
        await fs.promises.writeFile(dest, file.blob ? Buffer.from(file.blob) : Buffer.from(file.content ?? "", "utf-8"));
      }
      const stat = await fs.promises.stat(dest);
      accessed.push(target.id);
      result.files.push({ path: target.path, size: stat.size, ...(target.mentioned && target.mentioned !== target.path ? { mentioned: target.mentioned } : {}) });
    } catch {
      result.skipped.push(target.path);
    }
  }
  // Staged into an agent's workspace = accessed by an agent (Files → "Last accessed").
  await recordFileAccess(prisma, accessed, "agent");
  return result;
}

export async function stageReferencedFiles(opts: {
  prisma: PrismaLike;
  workspacePath: string;
  texts: (string | null | undefined)[];
}): Promise<StagedReferencedFiles> {
  const text = opts.texts.filter(Boolean).join("\n\n");
  const rows = await loadFileRows(opts.prisma);
  const indexed = rows.filter((r) => !r.isFolder).length;
  const indexPath = path.join(opts.workspacePath, FILES_INDEX_FILE);
  // A result left by an earlier run would answer the agent's next request before the worker has.
  await fs.promises.rm(path.join(opts.workspacePath, FILE_REQUESTS_RESULT_FILE), { force: true });
  if (indexed > 0) {
    await fs.promises.mkdir(opts.workspacePath, { recursive: true });
    await fs.promises.writeFile(indexPath, buildFilesIndex(rows));
  } else {
    await fs.promises.rm(indexPath, { force: true });
  }

  const refs = findFileReferences(text, rows);
  if (refs.length === 0) return { files: [], skipped: [], indexed };
  return { ...(await copyReferences(opts.prisma, opts.workspacePath, refs, rows)), indexed };
}

export interface FileRequestOutcome {
  copied: StagedFile[];
  notFound: { request: string; error: string; suggestions: string[] }[];
  error?: string;
}

/**
 * Serves a pending `.file-requests.json`, if there is one: resolves each path against the
 * user's Files, copies the matches into `files/…` and writes `.file-requests.result.json`
 * (the request file is removed first, so it's served once). Returns null when there was none.
 */
export async function serveFileRequests(prisma: PrismaLike, workspacePath: string): Promise<FileRequestOutcome | null> {
  const requestPath = path.join(workspacePath, FILE_REQUESTS_FILE);
  let raw: string;
  try {
    raw = await fs.promises.readFile(requestPath, "utf-8");
  } catch {
    return null;
  }
  await fs.promises.rm(requestPath, { force: true });

  const outcome: FileRequestOutcome = { copied: [], notFound: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = undefined;
    outcome.error = `${FILE_REQUESTS_FILE} isn't valid JSON — write an array of paths, e.g. ["Ai reference/take_2.m4a"]`;
  }
  if (!outcome.error) {
    const { requests, error } = parseFileRequests(parsed);
    if (error) outcome.error = error;
    if (requests.length > 0) {
      const rows = await loadFileRows(prisma);
      const refs: FileReference[] = [];
      for (const request of requests) {
        const resolved = resolveFileRequest(request, rows);
        if (resolved.ok) refs.push(resolved.ref);
        else outcome.notFound.push({ request, error: resolved.error, suggestions: resolved.suggestions });
      }
      const copied = await copyReferences(prisma, workspacePath, refs, rows);
      outcome.copied = copied.files;
      for (const skipped of copied.skipped) outcome.notFound.push({ request: skipped, error: "Couldn't be copied", suggestions: [] });
    }
  }

  const resultPath = path.join(workspacePath, FILE_REQUESTS_RESULT_FILE);
  const tmp = `${resultPath}.tmp`;
  await fs.promises.writeFile(tmp, `${JSON.stringify(outcome, null, 2)}\n`);
  await fs.promises.rename(tmp, resultPath);
  return outcome;
}

/**
 * Polls the workspace for `.file-requests.json` while the agent runs and serves each request.
 * Returns a stop function. Never throws; problems are logged.
 */
export function startFileRequestWatcher(opts: {
  prisma: PrismaLike;
  workspacePath: string;
  log: (message: string, level?: "system" | "error") => Promise<void> | void;
  intervalMs?: number;
}): () => void {
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const outcome = await serveFileRequests(opts.prisma, opts.workspacePath);
      if (outcome) {
        if (outcome.copied.length > 0) {
          await opts.log(`Agent fetched ${outcome.copied.length} file(s) from Files: ${outcome.copied.slice(0, 5).map((f) => f.path).join(", ")}${outcome.copied.length > 5 ? ", …" : ""}`, "system");
        }
        if (outcome.notFound.length > 0) {
          await opts.log(`Agent asked for file(s) not found in Files: ${outcome.notFound.slice(0, 5).map((f) => f.request).join(", ")}`, "system");
        }
        if (outcome.error) await opts.log(`Agent's file request couldn't be read: ${outcome.error}`, "system");
      }
    } catch (err) {
      await Promise.resolve(opts.log(`Couldn't serve the agent's file request: ${err instanceof Error ? err.message : String(err)}`, "error")).catch(() => {});
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => void tick(), opts.intervalMs ?? 2000);
  timer.unref?.();
  return () => clearInterval(timer);
}
