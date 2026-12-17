// DB/disk half of writing to the Files section (pure half: files-write.ts): making folders by
// path, and filing finished chunked uploads (src/lib/local-uploads.ts) into a folder. Shared by
// the Files page (/api/files/upload), the public API (/api/v1/files*, /api/v1/uploads) and MCP
// (create_folder, upload_files).
//
// An upload started for Files carries its folder (filesFolderId in its meta) and is filed by
// fileUploadIfDestined() as soon as its last chunk lands, so a script only has to send bytes.
import path from "path";
import { randomUUID } from "crypto";
import { prisma } from "@/lib/db";
import { isVirtualFolderId } from "@/lib/file-tree";
import { claimUpload, getUploadStatus, uploadFilesFolder, type UploadResult } from "@/lib/local-uploads";
import { contentTypeFor } from "@/lib/storage";
import { getTaskFilesDir } from "@/lib/task-files";
import { fileRowPath, isTaskOutputRoot } from "@/lib/files-browse";
import { freeEntryName, writableFolderPath } from "@/lib/files-write";

export interface FolderRef {
  id: string | null;
  path: string;
}

export interface FiledFile {
  id: string;
  name: string;
  size: number | null;
  mimeType: string | null;
  path: string;
}

const chainSelect = { id: true, name: true, parentId: true, taskId: true, taskOutput: true, isFolder: true } as const;

/** Files path of a folder row (its ancestors' names), "" for the top level. */
async function folderPath(id: string | null): Promise<string> {
  if (!id) return "";
  const chain: { name: string; parentId: string | null; taskId: string | null; taskOutput: boolean }[] = [];
  let current: string | null = id;
  for (let i = 0; current && i < 64; i++) {
    const row: { name: string; parentId: string | null; taskId: string | null; taskOutput: boolean } | null =
      await prisma.file.findUnique({ where: { id: current }, select: chainSelect });
    if (!row) break;
    chain.unshift(row);
    current = row.parentId;
  }
  return fileRowPath(chain);
}

/** Makes every missing folder along `rawPath` (like mkdir -p). The top level for "". */
export async function ensureFolderPath(rawPath: unknown): Promise<UploadResult<FolderRef & { created: string[] }>> {
  const p = writableFolderPath(rawPath);
  if (!p.ok) return { ok: false, status: 400, error: p.error };
  let parentId: string | null = null;
  const walked: string[] = [];
  const created: string[] = [];
  for (const name of p.parts) {
    walked.push(name);
    // At the top level, task output folders (shown under Task outputs) aren't the user's.
    const siblings: { id: string; name: string; isFolder: boolean; parentId: string | null; taskId: string | null; taskOutput: boolean }[] =
      await prisma.file.findMany({ where: { parentId, name }, select: chainSelect });
    const own = siblings.filter((s) => !isTaskOutputRoot(s));
    const folder = own.find((s) => s.isFolder);
    if (folder) {
      parentId = folder.id;
      continue;
    }
    if (own.length) return { ok: false, status: 409, error: `'${walked.join("/")}' is a file, not a folder.` };
    const row: { id: string } = await prisma.file.create({ data: { name, isFolder: true, parentId }, select: { id: true } });
    parentId = row.id;
    created.push(walked.join("/"));
  }
  return { ok: true, value: { id: parentId, path: walked.join("/"), created } };
}

/**
 * The folder a write goes into: an id (a real folder of the user's), else a path (made if
 * missing), else the top level.
 */
export async function resolveWriteFolder(ref: { folderId?: unknown; folderPath?: unknown }): Promise<UploadResult<FolderRef>> {
  const id = typeof ref.folderId === "string" ? ref.folderId.trim() : "";
  if (id) {
    if (isVirtualFolderId(id)) return { ok: false, status: 400, error: "Files can't be added to Task outputs or Agent tools. Pick another folder." };
    const row = await prisma.file.findUnique({ where: { id }, select: { isFolder: true } });
    if (!row?.isFolder) return { ok: false, status: 404, error: `No folder with id '${id}'.` };
    return { ok: true, value: { id, path: await folderPath(id) } };
  }
  const r = await ensureFolderPath(ref.folderPath ?? "");
  return r.ok ? { ok: true, value: { id: r.value.id, path: r.value.path } } : r;
}

async function takenNames(parentId: string | null): Promise<Set<string>> {
  const rows: { name: string }[] = await prisma.file.findMany({ where: { parentId }, select: { name: true } });
  return new Set(rows.map((r) => r.name));
}

/**
 * Moves finished uploads onto disk under the task-files dir and adds them to a folder
 * (renamed "name (1).ext" on a clash), served from File.diskPath with range support —
 * never loaded into memory or the DB. Stops at the first upload that isn't there or done.
 */
export async function fileUploads(uploadIds: string[], parentId: string | null): Promise<UploadResult<FiledFile[]>> {
  const base = await folderPath(parentId);
  const taken = await takenNames(parentId);
  const filed: FiledFile[] = [];
  for (const uploadId of uploadIds) {
    const status = await getUploadStatus(uploadId);
    if (!status) return { ok: false, status: 404, error: `Upload '${uploadId}' not found.` };
    const diskPath = path.posix.join("uploads", randomUUID(), status.name);
    const r = await claimUpload(uploadId, path.join(getTaskFilesDir(), diskPath));
    if (!r.ok) return r;
    const name = freeEntryName(r.value.name, taken);
    taken.add(name);
    const record = await prisma.file.create({
      data: { name, parentId, diskPath, mimeType: contentTypeFor(r.value.name), size: r.value.size },
      select: { id: true, name: true, size: true, mimeType: true },
    });
    filed.push({ ...record, path: base ? `${base}/${record.name}` : record.name });
  }
  return { ok: true, value: filed };
}

/**
 * Files a complete upload that was started for Files (see the file comment). Null when it
 * isn't complete or isn't meant for Files. A folder deleted in the meantime means the top level.
 */
export async function fileUploadIfDestined(uploadId: string): Promise<FiledFile | null> {
  const folderId = await uploadFilesFolder(uploadId);
  if (folderId === undefined) return null;
  const status = await getUploadStatus(uploadId);
  if (!status?.complete) return null;
  const parent = folderId ? await prisma.file.findUnique({ where: { id: folderId }, select: { isFolder: true } }) : null;
  let r: UploadResult<FiledFile[]>;
  try {
    r = await fileUploads([uploadId], parent?.isFolder ? folderId : null);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null; // claimed by a racing request
    throw err;
  }
  if (!r.ok) {
    // Another request filed it first (two PUTs racing on the last chunk can't both land).
    if (r.status === 404 || r.status === 409) return null;
    throw new Error(r.error);
  }
  return r.value[0] ?? null;
}
