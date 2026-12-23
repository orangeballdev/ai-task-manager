// Runtime half of download links (DB, fs, S3): finds a task's output files wherever they live
// and mints a URL for one. Pure rules (signing, paths, the download offer) are in
// src/lib/download-links.ts. Used by the MCP tools get_task / list_task_files /
// read_task_file / get_download_url and the Files tools (read_file).
import fs from "fs/promises";
import { randomBytes } from "crypto";
import { prisma } from "@/lib/db";
import { parseRemoteOutputs, type RemoteOutputFile } from "@/lib/storage";
import { presignDownloadUrl } from "@/lib/storage-runtime";
import { resolveTaskFilePath } from "@/lib/task-files";
import { resolveRealWorkspacePath } from "@/lib/api-v1-files";
import { agentToolDiskFile } from "@/lib/agent-tool-entries";
import { isAgentToolEntryId, isVirtualFolderId, LIBRARY_FOLDER_ID } from "@/lib/file-tree";
import {
  DOWNLOAD_LINK_TTL_MS,
  DOWNLOAD_LINK_TTL_SECONDS,
  DOWNLOAD_SECRET_SETTING_KEY,
  curlDownloadCommand,
  downloadFileName,
  outputRelativePath,
  savedOutputFiles,
  signDownloadToken,
  type DownloadTarget,
  type SavedFileRow,
  type SavedOutputFile,
  type TaskOutputSummary,
} from "@/lib/download-links";
import { currentOutputCopies, latestOutputFolder, outputFolderLabel, splitVersionPath } from "@/lib/output-versions";

/** The HMAC key for local download links: a Setting row, generated the first time it's needed. */
export async function getDownloadSecret(): Promise<string> {
  const row = await prisma.setting.findUnique({ where: { key: DOWNLOAD_SECRET_SETTING_KEY } });
  if (row?.value) return row.value;
  const value = randomBytes(32).toString("base64url");
  try {
    await prisma.setting.create({ data: { key: DOWNLOAD_SECRET_SETTING_KEY, value } });
    return value;
  } catch {
    // Another request created it first — use theirs, so both links verify.
    const again = await prisma.setting.findUnique({ where: { key: DOWNLOAD_SECRET_SETTING_KEY } });
    if (again?.value) return again.value;
    throw new Error("Could not create the download link secret");
  }
}

export async function localDownloadUrl(origin: string, target: DownloadTarget): Promise<{ url: string; expiresAt: string }> {
  const expiresAt = Date.now() + DOWNLOAD_LINK_TTL_MS;
  const token = signDownloadToken(target, await getDownloadSecret(), expiresAt);
  return { url: `${origin}/api/v1/downloads/${token}`, expiresAt: new Date(expiresAt).toISOString() };
}

export interface TaskOutputs {
  /** Latest version's folder in Files, e.g. "Task title/v2" (null when nothing was saved). */
  savedFolder: string | null;
  /** The latest version's files. */
  saved: SavedOutputFile[];
  remote: RemoteOutputFile[];
  /** Number of the latest version (null for output saved before versions had folders of their own). */
  version: number | null;
  /** Every version in Files, oldest first, for asking for a file of an earlier one ("v1/report.md"). */
  versions: { version: number; files: SavedOutputFile[] }[];
}

/** A task's latest outputs, in the Files section and in remote storage. */
export async function getTaskOutputs(taskId: string, remoteOutputsJson?: string | null): Promise<TaskOutputs> {
  const rows: SavedFileRow[] = await prisma.file.findMany({
    where: { taskId },
    select: { id: true, parentId: true, name: true, isFolder: true, size: true, mimeType: true, createdAt: true, outputVersion: true },
  });
  const root = latestOutputFolder(rows);
  const remoteJson =
    remoteOutputsJson !== undefined
      ? remoteOutputsJson
      : (await prisma.task.findUnique({ where: { id: taskId }, select: { remoteOutputs: true } }))?.remoteOutputs;
  const manifest = parseRemoteOutputs(remoteJson);
  const current = currentOutputCopies(root?.outputVersion, manifest?.version);
  return {
    savedFolder: root && current.saved ? outputFolderLabel(rows, root) : null,
    saved: root && current.saved ? savedOutputFiles(rows, root.id) : [],
    remote: current.remote ? manifest?.files ?? [] : [],
    version: Math.max(root?.outputVersion ?? 0, manifest?.version ?? 0) || null,
    versions: rows
      .filter((r) => r.isFolder && typeof r.outputVersion === "number")
      .sort((a, b) => a.outputVersion! - b.outputVersion!)
      .map((r) => ({ version: r.outputVersion!, files: savedOutputFiles(rows, r.id) })),
  };
}

/**
 * The saved file at `rel` (relative to output/): from the latest version, or from a particular
 * one when the path starts with it ("v1/report.md") and the latest has no such path itself.
 */
export function findSavedOutput(outputs: Pick<TaskOutputs, "saved" | "versions">, rel: string): SavedOutputFile | null {
  const latest = outputs.saved.find((f) => f.path === rel);
  if (latest) return latest;
  const at = splitVersionPath(rel);
  return at ? outputs.versions.find((v) => v.version === at.version)?.files.find((f) => f.path === at.path) ?? null : null;
}

/** Saved + remote outputs as one list (a file in both places is listed once, as "files"). */
export function summarizeOutputs(outputs: TaskOutputs): TaskOutputSummary[] {
  const seen = new Set(outputs.saved.map((f) => f.path));
  return [
    ...outputs.saved.map((f) => ({ path: f.path, size: f.size, location: "files" as const })),
    ...outputs.remote.filter((f) => !seen.has(f.path)).map((f) => ({ path: f.path, size: f.size, location: "remote" as const })),
  ];
}

export type DownloadSource = "files" | "remote" | "workspace";

export interface DownloadLink {
  source: DownloadSource;
  path: string;
  name: string;
  size: number | null;
  url: string;
  expiresAt: string;
  curl: string;
}

export type DownloadLinkResult = { ok: true; link: DownloadLink } | { ok: false; error: string };

/**
 * A download URL for one of a task's files. Without `source` it looks in the Files section
 * (latest version, or an earlier one with a "v1/…" path), then remote storage, then the live
 * workspace.
 */
export async function taskDownloadLink(
  taskId: string,
  rawPath: string,
  origin: string,
  source?: DownloadSource,
): Promise<DownloadLinkResult> {
  const rel = outputRelativePath(rawPath);
  const outputs = await getTaskOutputs(taskId);
  const order: DownloadSource[] = source ? [source] : ["files", "remote", "workspace"];

  for (const s of order) {
    if (s === "files" && rel) {
      const f = findSavedOutput(outputs, rel);
      if (f) {
        const { url, expiresAt } = await localDownloadUrl(origin, { kind: "file", fileId: f.fileId });
        return ok("files", f.path, f.size, url, expiresAt);
      }
    }
    if (s === "remote" && rel) {
      const f = outputs.remote.find((x) => x.path === rel)
        ?? outputs.remote.find((x) => outputs.version !== null && `v${outputs.version}/${x.path}` === rel);
      if (f) {
        const manifest = parseRemoteOutputs(
          (await prisma.task.findUnique({ where: { id: taskId }, select: { remoteOutputs: true } }))?.remoteOutputs,
        );
        const conn = manifest?.connectionId
          ? await prisma.storageConnection.findUnique({ where: { id: manifest.connectionId } })
          : null;
        if (!conn) return { ok: false, error: `'${f.path}' is in remote storage, but its storage connection no longer exists.` };
        const url = await presignDownloadUrl(conn, f.key, { filename: downloadFileName(f.path), expiresIn: DOWNLOAD_LINK_TTL_SECONDS });
        return ok("remote", f.path, f.size, url, new Date(Date.now() + DOWNLOAD_LINK_TTL_MS).toISOString());
      }
    }
    if (s === "workspace") {
      // Workspace paths are relative to the workspace root (as list_task_files returns them).
      const wsPath = rawPath.trim().replace(/^\.\//, "");
      const abs = await resolveRealWorkspacePath(taskId, wsPath);
      if (abs) {
        const stat = await fs.stat(abs).catch(() => null);
        if (stat?.isFile()) {
          const { url, expiresAt } = await localDownloadUrl(origin, { kind: "workspace", taskId, path: wsPath });
          return ok("workspace", wsPath, stat.size, url, expiresAt);
        }
      }
    }
  }

  return {
    ok: false,
    error:
      `No file '${rawPath}' found ${source ? `in ${source}` : "in this task's saved outputs, remote outputs or workspace"}. ` +
      `get_task lists its outputs; list_task_files lists the workspace.`,
  };
}

function ok(source: DownloadSource, path: string, size: number | null, url: string, expiresAt: string): DownloadLinkResult {
  const name = downloadFileName(path);
  return { ok: true, link: { source, path, name, size, url, expiresAt, curl: curlDownloadCommand(url, name) } };
}

/**
 * A download URL for any file in the Files section, by id — a File row, or an Agent tools
 * file (a Library file or an approved downloaded file; ids from agentToolEntryId()).
 */
export async function fileDownloadLink(fileId: string, origin: string): Promise<DownloadLinkResult> {
  if (isVirtualFolderId(fileId) || fileId === LIBRARY_FOLDER_ID) {
    return { ok: false, error: "That's a folder — download its files one by one (list_files shows them)." };
  }
  if (isAgentToolEntryId(fileId)) {
    const file = await agentToolDiskFile(prisma, fileId);
    if (!file) return { ok: false, error: `'${fileId}' isn't a single downloadable file (pip/npm packages and plugin downloads aren't).` };
    const stat = await fs.stat(file.path).catch(() => null);
    if (!stat) return { ok: false, error: `'${file.name}' isn't on disk here.` };
    const { url, expiresAt } = await localDownloadUrl(origin, { kind: "file", fileId });
    const name = downloadFileName(file.name);
    return { ok: true, link: { source: "files", path: file.name, name, size: stat.size, url, expiresAt, curl: curlDownloadCommand(url, name) } };
  }
  const file = await prisma.file.findUnique({ where: { id: fileId }, select: { id: true, name: true, isFolder: true, size: true } });
  if (!file) return { ok: false, error: `No file with id '${fileId}'.` };
  if (file.isFolder) return { ok: false, error: `'${file.name}' is a folder — download its files one by one.` };
  const { url, expiresAt } = await localDownloadUrl(origin, { kind: "file", fileId });
  const name = downloadFileName(file.name);
  return { ok: true, link: { source: "files", path: file.name, name, size: file.size, url, expiresAt, curl: curlDownloadCommand(url, name) } };
}

export type SavedReadResult =
  | { ok: true; content: string; size: number; modifiedAt: string }
  | { ok: false; reason: "not_found" | "too_large" | "binary"; size?: number };

/**
 * Reads a text output from the Files section — read_task_file's fallback once the workspace
 * has been cleaned up. Same limits as the workspace read (maxBytes, text only).
 */
export async function readSavedOutput(taskId: string, rawPath: string, maxBytes: number): Promise<SavedReadResult> {
  const rel = outputRelativePath(rawPath);
  if (!rel) return { ok: false, reason: "not_found" };
  const f = findSavedOutput(await getTaskOutputs(taskId), rel);
  if (!f) return { ok: false, reason: "not_found" };
  const row = await prisma.file.findUnique({ where: { id: f.fileId } });
  if (!row) return { ok: false, reason: "not_found" };
  return readFileRowText(row, maxBytes);
}

/** Looks like a binary file: a NUL byte in the first 8 KB. */
export function looksBinary(buffer: Buffer): boolean {
  return buffer.subarray(0, 8000).includes(0);
}

/**
 * A Files-section row's text, wherever its bytes are (inline content, the task-files dir or
 * the blob column). Shared by read_task_file's saved-output fallback and MCP read_file.
 */
export async function readFileRowText(
  row: { content: string | null; diskPath: string | null; blob: Uint8Array | null; size: number | null; updatedAt: Date },
  maxBytes: number,
): Promise<SavedReadResult> {
  const modifiedAt = row.updatedAt.toISOString();
  if (row.content !== null && row.content !== undefined) {
    const size = row.size ?? Buffer.byteLength(row.content);
    return { ok: true, content: row.content, size, modifiedAt };
  }
  let buffer: Buffer;
  if (row.diskPath) {
    let abs: string;
    try {
      abs = resolveTaskFilePath(row.diskPath);
    } catch {
      return { ok: false, reason: "not_found" };
    }
    return readDiskText(abs, maxBytes);
  } else if (row.blob) {
    buffer = Buffer.from(row.blob);
    if (buffer.length > maxBytes) return { ok: false, reason: "too_large", size: buffer.length };
  } else {
    return { ok: true, content: "", size: 0, modifiedAt };
  }
  if (looksBinary(buffer)) return { ok: false, reason: "binary", size: buffer.length };
  return { ok: true, content: buffer.toString("utf-8"), size: buffer.length, modifiedAt };
}

/** A text file on disk, with the same limits (maxBytes, no binary). */
export async function readDiskText(abs: string, maxBytes: number): Promise<SavedReadResult> {
  const stat = await fs.stat(abs).catch(() => null);
  if (!stat || !stat.isFile()) return { ok: false, reason: "not_found" };
  if (stat.size > maxBytes) return { ok: false, reason: "too_large", size: stat.size };
  const buffer = await fs.readFile(abs);
  if (looksBinary(buffer)) return { ok: false, reason: "binary", size: buffer.length };
  return { ok: true, content: buffer.toString("utf-8"), size: buffer.length, modifiedAt: stat.mtime.toISOString() };
}
