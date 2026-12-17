// Files uploaded from the user's computer as task inputs (Input Files → "From this
// computer"). They're referenced from a task's `storageInputs` as a `{ local: [...] }`
// entry, and the worker copies them into the workspace's input/ next to bucket inputs
// (stageStorageInputs in storage-runtime.ts).
//
// Footage is big, and the proxy (src/proxy.ts) buffers request bodies only up to 10 MB,
// so files go up in chunks: POST creates an empty upload, each PUT appends one chunk at
// the expected offset, and the file is complete once it reaches its declared size. The
// browser shrinks its chunks when a reverse proxy in front of the app (ingress-nginx and
// nginx default to 1 MB) refuses them. Each upload is a folder under the attachments dir,
// which is on storage the app and worker share (ATTACHMENTS_PATH in Docker): `data` (the
// bytes) and `meta.json` (name, size, and the hash of its upload token).
//
// Three ways in, one store: the UI (/api/uploads, signed-in session), the public API
// (/api/v1/uploads, API key) and MCP (create_upload). The last two hand back an *upload
// token* (tm_upl_…) scoped to that one upload for 24 hours, so a script or an MCP client
// can send the bytes with curl without holding an API key.
//
// Cleanup: one upload can be referenced by several tasks (a recurring template and the
// runs it spawns, subtasks, a re-created task), so a file is only removed once no task
// references it. Every task-delete path collects its tasks' upload ids first
// (uploadIdsOfTasks) and releases them after the delete (releaseUploadsInBackground);
// runCleanup() also sweeps uploads nobody has referenced for a day (abandoned forms,
// files removed from a task while editing it).

import fs from "fs";
import fsp from "fs/promises";
import path from "path";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "crypto";
import { getAttachmentsDir } from "./attachments";
import { isUploadId, safeUploadName, selectOrphanUploads, uploadIdsIn, type LocalInputFile } from "./storage";

/** Largest chunk a PUT may carry; the browser starts at 8 MB, under the proxy's 10 MB buffer. */
export const MAX_UPLOAD_CHUNK_BYTES = 9 * 1024 * 1024;
/** Chunk size suggested to API/MCP clients. */
export const SUGGESTED_UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024;
/** Largest single file (50 GB). */
export const MAX_UPLOAD_FILE_BYTES = 50 * 1024 * 1024 * 1024;
/** How long an upload token is accepted. */
export const UPLOAD_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
export const UPLOAD_TOKEN_PREFIX = "tm_upl_";

export function getUploadsDir(): string {
  return path.join(getAttachmentsDir(), "uploads");
}

/** On-disk path of an upload's bytes, or null for an id that isn't one. */
export function uploadPath(id: string, dir: string = getUploadsDir()): string | null {
  return isUploadId(id) ? path.join(dir, id, "data") : null;
}

interface UploadMeta {
  name: string;
  size: number;
  createdAt: string;
  tokenHash?: string;
  tokenExpiresAt?: string;
  /**
   * Set when the upload is meant for the Files section rather than a task: the folder it's
   * filed into once complete (null = the top level). See src/lib/files-write-store.ts.
   */
  filesFolderId?: string | null;
}

export interface UploadStatus extends LocalInputFile {
  received: number;
  complete: boolean;
}

export type UploadResult<T> = { ok: true; value: T } | { ok: false; status: number; error: string };

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

async function readMeta(id: string): Promise<UploadMeta | null> {
  if (!isUploadId(id)) return null;
  try {
    return JSON.parse(await fsp.readFile(path.join(getUploadsDir(), id, "meta.json"), "utf8")) as UploadMeta;
  } catch {
    return null;
  }
}

/**
 * Starts an upload: an empty file to append chunks to. With `withToken`, also mints an
 * upload token (returned once, only its hash is kept) that can send chunks to it.
 */
export async function createUpload(
  name: unknown,
  size: unknown,
  opts: { withToken?: boolean; now?: Date; filesFolderId?: string | null } = {},
): Promise<UploadResult<LocalInputFile & { uploadToken?: string; tokenExpiresAt?: string }>> {
  const clean = safeUploadName(name);
  if (!clean) return { ok: false, status: 400, error: "A file name is required." };
  if (typeof size !== "number" || !Number.isInteger(size) || size < 0) return { ok: false, status: 400, error: "'size' must be a whole number of bytes." };
  if (size > MAX_UPLOAD_FILE_BYTES) return { ok: false, status: 413, error: `${clean} is larger than the 50 GB limit.` };
  const now = opts.now ?? new Date();
  const id = randomUUID();
  const folder = path.join(getUploadsDir(), id);
  await fsp.mkdir(folder, { recursive: true });
  const meta: UploadMeta = { name: clean, size, createdAt: now.toISOString() };
  if (opts.filesFolderId !== undefined) meta.filesFolderId = opts.filesFolderId;
  let uploadToken: string | undefined;
  if (opts.withToken) {
    uploadToken = `${UPLOAD_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
    meta.tokenHash = hashToken(uploadToken);
    meta.tokenExpiresAt = new Date(now.getTime() + UPLOAD_TOKEN_TTL_MS).toISOString();
  }
  await fsp.writeFile(path.join(folder, "data"), "");
  await fsp.writeFile(path.join(folder, "meta.json"), JSON.stringify(meta));
  return { ok: true, value: { id, name: clean, size, ...(uploadToken && { uploadToken, tokenExpiresAt: meta.tokenExpiresAt }) } };
}

/** Whether an upload with this id exists (its meta is there). */
export async function uploadExists(id: string): Promise<boolean> {
  return (await readMeta(id)) !== null;
}

/**
 * The Files folder a finished upload is filed into (null = top level), or undefined for an
 * upload that isn't meant for Files (a task input).
 */
export async function uploadFilesFolder(id: string): Promise<string | null | undefined> {
  const meta = await readMeta(id);
  return meta && "filesFolderId" in meta ? (meta.filesFolderId ?? null) : undefined;
}

/** Whether `token` is this upload's (unexpired) upload token. */
export async function checkUploadToken(id: string, token: string, now: Date = new Date()): Promise<boolean> {
  const meta = await readMeta(id);
  if (!meta?.tokenHash || !meta.tokenExpiresAt || new Date(meta.tokenExpiresAt) <= now) return false;
  const a = Buffer.from(meta.tokenHash, "hex");
  const b = Buffer.from(hashToken(token), "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function getUploadStatus(id: string): Promise<UploadStatus | null> {
  const meta = await readMeta(id);
  const file = uploadPath(id);
  if (!meta || !file) return null;
  let received = 0;
  try { received = (await fsp.stat(file)).size; } catch { return null; }
  return { id, name: meta.name, size: meta.size, received, complete: received === meta.size };
}

/**
 * Appends one chunk. `offset` must equal the bytes already received, so a retried or
 * out-of-order chunk is refused (409, with the current size) instead of corrupting the file.
 */
export async function appendUploadChunk(id: string, offset: number, chunk: Uint8Array): Promise<UploadResult<UploadStatus>> {
  const meta = await readMeta(id);
  const file = uploadPath(id);
  if (!meta || !file || !fs.existsSync(file)) return { ok: false, status: 404, error: "Upload not found." };
  if (chunk.byteLength > MAX_UPLOAD_CHUNK_BYTES) return { ok: false, status: 413, error: "Chunk too large (max 9 MB)." };
  const current = (await fsp.stat(file)).size;
  if (offset !== current) return { ok: false, status: 409, error: `Expected offset ${current}.` };
  if (current + chunk.byteLength > meta.size) return { ok: false, status: 400, error: "Chunk goes past the file's declared size." };
  await fsp.appendFile(file, chunk);
  const received = current + chunk.byteLength;
  return { ok: true, value: { id, name: meta.name, size: meta.size, received, complete: received === meta.size } };
}

/**
 * Moves a finished upload's bytes to `dest` (creating its folder) and removes the upload,
 * for stores that keep files elsewhere: task attachments and the Files section. A rename
 * when both are on one volume, else a streamed copy, so a multi-GB file never sits in memory.
 */
export async function claimUpload(id: string, dest: string): Promise<UploadResult<LocalInputFile>> {
  const status = await getUploadStatus(id);
  const file = uploadPath(id);
  if (!status || !file) return { ok: false, status: 404, error: "Upload not found." };
  if (!status.complete) return { ok: false, status: 409, error: `${status.name} hasn't finished uploading (${status.received} of ${status.size} bytes).` };
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  try {
    await fsp.rename(file, dest);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
    await fsp.copyFile(file, dest);
  }
  await deleteUpload(id);
  return { ok: true, value: { id, name: status.name, size: status.size } };
}

export async function deleteUpload(id: string): Promise<boolean> {
  if (!isUploadId(id)) return false;
  await fsp.rm(path.join(getUploadsDir(), id), { recursive: true, force: true });
  return true;
}

/** How long an upload no task references is kept before the periodic sweep removes it. */
export const ORPHAN_UPLOAD_GRACE_MS = 24 * 60 * 60 * 1000;

// Called from the app's routes and the worker, which have different Prisma clients.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type PrismaLike = any;

const HAS_LOCAL_INPUTS = { storageInputs: { contains: '"local"' } };

/** Upload ids referenced by the tasks matching `where` — read before deleting them. */
export async function uploadIdsOfTasks(prisma: PrismaLike, where: object): Promise<string[]> {
  const rows: { storageInputs: string | null }[] = await prisma.task.findMany({
    where: { AND: [where, HAS_LOCAL_INPUTS] },
    select: { storageInputs: true },
  });
  return [...new Set(rows.flatMap((r) => uploadIdsIn(r.storageInputs)))];
}

async function referencedUploadIds(prisma: PrismaLike): Promise<Set<string>> {
  const rows: { storageInputs: string | null }[] = await prisma.task.findMany({ where: HAS_LOCAL_INPUTS, select: { storageInputs: true } });
  return new Set(rows.flatMap((r) => uploadIdsIn(r.storageInputs)));
}

/** Deletes the given uploads unless a remaining task still references them. Returns how many were removed. */
export async function releaseUploads(prisma: PrismaLike, ids: string[]): Promise<number> {
  if (ids.length === 0) return 0;
  const referenced = await referencedUploadIds(prisma);
  let removed = 0;
  for (const id of ids) {
    if (referenced.has(id)) continue;
    if (await deleteUpload(id)) removed++;
  }
  return removed;
}

/** releaseUploads() without holding up the response; failures are only logged. */
export function releaseUploadsInBackground(prisma: PrismaLike, ids: string[]): void {
  if (ids.length === 0) return;
  releaseUploads(prisma, ids).catch((err) => console.error("Failed to remove uploaded input files:", err));
}

/** Removes uploads no task has referenced for ORPHAN_UPLOAD_GRACE_MS. Returns how many. */
export async function sweepOrphanUploads(prisma: PrismaLike, now: number = Date.now()): Promise<number> {
  const dir = getUploadsDir();
  let names: string[];
  try { names = await fsp.readdir(dir); } catch { return 0; }
  const files: { name: string; mtimeMs: number }[] = [];
  for (const name of names) {
    // The data file's mtime moves with every chunk, so a slow upload isn't swept mid-way.
    try { files.push({ name, mtimeMs: (await fsp.stat(path.join(dir, name, "data"))).mtimeMs }); } catch {
      try { files.push({ name, mtimeMs: (await fsp.stat(path.join(dir, name))).mtimeMs }); } catch { /* gone already */ }
    }
  }
  const orphans = selectOrphanUploads(files, await referencedUploadIds(prisma), now, ORPHAN_UPLOAD_GRACE_MS);
  for (const id of orphans) await deleteUpload(id);
  return orphans.length;
}

/** DELETE from a client: refused while any task still uses the upload, so a queued task can't lose its input. */
export async function deleteUnusedUpload(prisma: PrismaLike, id: string): Promise<"deleted" | "in_use" | "invalid"> {
  if (!isUploadId(id)) return "invalid";
  if ((await referencedUploadIds(prisma)).has(id)) return "in_use";
  await deleteUpload(id);
  return "deleted";
}
