// Disk + DB half of the Library (pure half: library.ts). Files arrive through the chunked
// upload store (/api/uploads, src/lib/local-uploads.ts), so they can be as big as task inputs
// (models are), and are then moved into <ATTACHMENTS_PATH>/library/<id>/<name>, which the app
// and the worker share like other attachments.
import fs from "fs";
import fsp from "fs/promises";
import path from "path";
import { getAttachmentsDir } from "./attachments";
import { deleteUpload, getUploadStatus, uploadPath } from "./local-uploads";
import { parseLibraryFields, planLibrarySave, type LibraryFileLike, type LibrarySaveRequest } from "./library";

/* eslint-disable @typescript-eslint/no-explicit-any */
type PrismaLike = any;

export function getLibraryDir(): string {
  return path.join(getAttachmentsDir(), "library");
}

/** Absolute path of a library file's bytes. */
export function libraryFilePath(file: Pick<LibraryFileLike, "id" | "name">, dir: string = getLibraryDir()): string {
  return path.join(dir, file.id, file.name);
}

export type LibraryResult<T> = { ok: true; value: T } | { ok: false; status: number; error: string };

export async function listLibraryFiles(prisma: PrismaLike): Promise<LibraryFileLike[]> {
  return prisma.libraryFile.findMany({ orderBy: { name: "asc" } });
}

async function nameTaken(prisma: PrismaLike, name: string, exceptId?: string): Promise<boolean> {
  const row = await prisma.libraryFile.findUnique({ where: { name } });
  return !!row && row.id !== exceptId;
}

/** Turns a finished upload into a library file (the upload's bytes are moved, not copied). */
export async function addLibraryFileFromUpload(
  prisma: PrismaLike,
  body: { uploadId?: unknown; name?: unknown; description?: unknown; workloads?: unknown },
): Promise<LibraryResult<LibraryFileLike>> {
  if (typeof body.uploadId !== "string") return { ok: false, status: 400, error: "'uploadId' is required." };
  const upload = await getUploadStatus(body.uploadId);
  const src = uploadPath(body.uploadId);
  if (!upload || !src) return { ok: false, status: 404, error: "Upload not found." };
  if (!upload.complete) return { ok: false, status: 409, error: `The upload isn't finished (${upload.received} of ${upload.size} bytes).` };
  const fields = parseLibraryFields({ name: body.name ?? upload.name, description: body.description ?? "", workloads: body.workloads ?? null });
  if (!fields.ok) return { ok: false, status: 400, error: fields.error };
  const name = fields.value.name!;
  if (await nameTaken(prisma, name)) return { ok: false, status: 409, error: `The library already has a file called ${name}. Rename one of them.` };

  const row = await prisma.libraryFile.create({
    data: { name, description: fields.value.description ?? "", workloads: fields.value.workloads ?? null, size: upload.size },
  });
  try {
    const dest = libraryFilePath(row);
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    await fsp.rename(src, dest);
    // Read-only, as a reminder to agents (and anything else) that this is shared.
    await fsp.chmod(dest, 0o444);
    await deleteUpload(body.uploadId);
  } catch (err) {
    await prisma.libraryFile.delete({ where: { id: row.id } }).catch(() => {});
    await fsp.rm(path.join(getLibraryDir(), row.id), { recursive: true, force: true });
    return { ok: false, status: 500, error: `Couldn't store the file: ${err instanceof Error ? err.message : String(err)}` };
  }
  return { ok: true, value: row };
}

/**
 * Saves a file an agent asked to keep (.library-save.json) into the library: creates it, or
 * replaces a file an agent saved earlier under the same name (planLibrarySave()); a file the
 * user uploaded is never overwritten. The bytes are copied, the source is left in place.
 */
export async function saveLibraryFileFromPath(
  prisma: PrismaLike,
  src: string,
  req: Pick<LibrarySaveRequest, "name" | "description" | "workloads">,
  sourceTaskId: string,
): Promise<LibraryResult<{ file: LibraryFileLike; replaced: boolean }>> {
  const stat = await fsp.stat(src).catch(() => null);
  if (!stat) return { ok: false, status: 404, error: "the file doesn't exist" };
  if (!stat.isFile()) return { ok: false, status: 400, error: "it isn't a regular file (folders can't be saved)" };

  const existing = await prisma.libraryFile.findUnique({ where: { name: req.name } });
  const plan = planLibrarySave(existing);
  if (plan.action === "refuse") return { ok: false, status: 409, error: plan.reason };

  const data = { description: req.description, workloads: req.workloads, size: stat.size, sourceTaskId };
  const row: LibraryFileLike = plan.action === "replace"
    ? existing
    : await prisma.libraryFile.create({ data: { name: req.name, ...data } });
  const dest = libraryFilePath(row);
  const tmp = `${dest}.saving-${process.pid}`;
  try {
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    await fsp.copyFile(src, tmp);
    await fsp.chmod(tmp, 0o444);
    // rename() replaces the old (read-only) bytes atomically: a task reading it never sees half a file.
    await fsp.rename(tmp, dest);
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    if (plan.action === "create") {
      await prisma.libraryFile.delete({ where: { id: row.id } }).catch(() => {});
      await fsp.rm(path.join(getLibraryDir(), row.id), { recursive: true, force: true });
    }
    return { ok: false, status: 500, error: `couldn't store it: ${err instanceof Error ? err.message : String(err)}` };
  }
  const file = plan.action === "replace" ? await prisma.libraryFile.update({ where: { id: row.id }, data }) : row;
  return { ok: true, value: { file, replaced: plan.action === "replace" } };
}

export async function updateLibraryFile(
  prisma: PrismaLike,
  id: string,
  body: { name?: unknown; description?: unknown; workloads?: unknown },
): Promise<LibraryResult<LibraryFileLike>> {
  const existing = await prisma.libraryFile.findUnique({ where: { id } });
  if (!existing) return { ok: false, status: 404, error: "Library file not found." };
  const fields = parseLibraryFields(body);
  if (!fields.ok) return { ok: false, status: 400, error: fields.error };
  const { name } = fields.value;
  if (name && name !== existing.name) {
    if (await nameTaken(prisma, name, id)) return { ok: false, status: 409, error: `The library already has a file called ${name}.` };
    await fsp.rename(libraryFilePath(existing), libraryFilePath({ id, name }));
  }
  const row = await prisma.libraryFile.update({ where: { id }, data: fields.value });
  return { ok: true, value: row };
}

export async function deleteLibraryFile(prisma: PrismaLike, id: string): Promise<boolean> {
  const existing = await prisma.libraryFile.findUnique({ where: { id } });
  if (!existing) return false;
  await prisma.libraryFile.delete({ where: { id } });
  await fsp.rm(path.join(getLibraryDir(), id), { recursive: true, force: true });
  return true;
}

/** Library files whose bytes are actually on this machine's disk (a worker on another host may not share the volume). */
export function presentOnDisk<T extends LibraryFileLike>(files: T[]): T[] {
  return files.filter((f) => fs.existsSync(libraryFilePath(f)));
}
