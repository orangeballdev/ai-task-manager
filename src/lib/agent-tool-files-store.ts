// Disk + DB half of the Agent tools reference files (pure half: agent-tool-files.ts). Files
// arrive through the chunked upload store (/api/uploads, src/lib/local-uploads.ts), so they can
// be as big as task inputs (models are), and are then moved into
// <ATTACHMENTS_PATH>/agent-tools/<id>/<name> (a file, or a folder's whole tree), which the app
// and the worker share like other attachments. Everything stored is made read-only.
import fs from "fs";
import fsp from "fs/promises";
import path from "path";
import { getAttachmentsDir } from "./attachments";
import { claimUpload, getUploadStatus } from "./local-uploads";
import {
  libraryRowToAgentToolFile,
  parseAgentToolFields,
  parseAgentToolUploadLayout,
  planAgentToolSave,
  type AgentToolFileLike,
  type AgentToolSaveRequest,
  type LegacyLibraryRow,
} from "./agent-tool-files";

/* eslint-disable @typescript-eslint/no-explicit-any */
type PrismaLike = any;

/** Where Agent tools reference files live (CTM_AGENT_TOOLS_DIR; CTM_LIBRARY_DIR is an alias). */
export function getAgentToolFilesDir(): string {
  return path.join(getAttachmentsDir(), "agent-tools");
}

/** Where the old Library kept its files; after the migration it's a symlink to getAgentToolFilesDir(). */
export function getLegacyLibraryDir(): string {
  return path.join(getAttachmentsDir(), "library");
}

/** Absolute path of an item's bytes: the file, or the folder holding its tree. */
export function agentToolFilePath(file: Pick<AgentToolFileLike, "id" | "name">, dir: string = getAgentToolFilesDir()): string {
  return path.join(dir, file.id, file.name);
}

export type AgentToolFileResult<T> = { ok: true; value: T } | { ok: false; status: number; error: string };

export async function listAgentToolFiles(prisma: PrismaLike): Promise<AgentToolFileLike[]> {
  return prisma.agentToolFile.findMany({ orderBy: { name: "asc" } });
}

async function nameTaken(prisma: PrismaLike, name: string, exceptId?: string): Promise<boolean> {
  const row = await prisma.agentToolFile.findUnique({ where: { name } });
  return !!row && row.id !== exceptId;
}

/** chmod a-w on a file or a whole tree (folders keep +x so they can be listed). */
async function makeReadOnly(p: string): Promise<void> {
  const st = await fsp.lstat(p);
  if (st.isDirectory()) {
    for (const child of await fsp.readdir(p)) await makeReadOnly(path.join(p, child));
    await fsp.chmod(p, 0o555);
  } else if (st.isFile()) {
    await fsp.chmod(p, 0o444);
  }
}

/** Removes a tree that makeReadOnly() locked (rm can't unlink inside a 0o555 folder as non-root). */
async function removeTree(p: string): Promise<void> {
  const unlock = async (q: string) => {
    const st = await fsp.lstat(q).catch(() => null);
    if (!st?.isDirectory()) return;
    await fsp.chmod(q, 0o755).catch(() => {});
    for (const child of await fsp.readdir(q).catch(() => [] as string[])) await unlock(path.join(q, child));
  };
  await unlock(p);
  await fsp.rm(p, { recursive: true, force: true });
}

/**
 * Adds a finished upload to Agent tools: one file, or a folder whose files were uploaded one
 * by one (`files: [{ uploadId, path: "bj-kit/scripts/reels/reel_link_av.py" }, …]`, layout checked by
 * parseAgentToolUploadLayout()). The uploads' bytes are moved, not copied.
 */
export async function addAgentToolFileFromUploads(
  prisma: PrismaLike,
  body: { files?: unknown; name?: unknown; description?: unknown; workloads?: unknown },
): Promise<AgentToolFileResult<AgentToolFileLike>> {
  const layout = parseAgentToolUploadLayout(body.files);
  if (!layout.ok) return { ok: false, status: 400, error: layout.error };
  let size = 0;
  for (const f of layout.value.files) {
    const status = await getUploadStatus(f.uploadId);
    if (!status) return { ok: false, status: 404, error: `The upload of ${f.segments.join("/")} wasn't found.` };
    if (!status.complete) return { ok: false, status: 409, error: `${f.segments.join("/")} hasn't finished uploading (${status.received} of ${status.size} bytes).` };
    size += status.size;
  }
  const fields = parseAgentToolFields({ name: body.name ?? layout.value.name, description: body.description ?? "", workloads: body.workloads ?? null });
  if (!fields.ok) return { ok: false, status: 400, error: fields.error };
  const name = fields.value.name!;
  if (await nameTaken(prisma, name)) return { ok: false, status: 409, error: `Agent tools already has something called ${name}. Rename one of them.` };

  const row = await prisma.agentToolFile.create({
    data: {
      name,
      isFolder: layout.value.isFolder,
      description: fields.value.description ?? "",
      workloads: fields.value.workloads ?? null,
      size,
      fileCount: layout.value.files.length,
    },
  });
  const root = agentToolFilePath(row);
  try {
    for (const f of layout.value.files) {
      // The top-level segment is replaced by the (possibly renamed) item name.
      const dest = layout.value.isFolder ? path.join(root, ...f.segments.slice(1)) : root;
      const r = await claimUpload(f.uploadId, dest);
      if (!r.ok) throw new Error(r.error);
    }
    // Read-only, as a reminder to agents (and anything else) that this is shared.
    await makeReadOnly(root);
  } catch (err) {
    await prisma.agentToolFile.delete({ where: { id: row.id } }).catch(() => {});
    await removeTree(path.join(getAgentToolFilesDir(), row.id));
    return { ok: false, status: 500, error: `Couldn't store it: ${err instanceof Error ? err.message : String(err)}` };
  }
  return { ok: true, value: row };
}

/**
 * Saves a file an agent asked to keep (.agent-tools-save.json) into Agent tools: creates it, or
 * replaces a file an agent saved earlier under the same name (planAgentToolSave()); anything the
 * user uploaded is never overwritten. The bytes are copied, the source is left in place.
 */
export async function saveAgentToolFileFromPath(
  prisma: PrismaLike,
  src: string,
  req: Pick<AgentToolSaveRequest, "name" | "description" | "workloads">,
  sourceTaskId: string,
): Promise<AgentToolFileResult<{ file: AgentToolFileLike; replaced: boolean }>> {
  const stat = await fsp.stat(src).catch(() => null);
  if (!stat) return { ok: false, status: 404, error: "the file doesn't exist" };
  if (!stat.isFile()) return { ok: false, status: 400, error: "it isn't a regular file (folders can't be saved)" };

  const existing = await prisma.agentToolFile.findUnique({ where: { name: req.name } });
  const plan = planAgentToolSave(existing);
  if (plan.action === "refuse") return { ok: false, status: 409, error: plan.reason };

  const data = { description: req.description, workloads: req.workloads, size: stat.size, fileCount: 1, sourceTaskId };
  const row: AgentToolFileLike = plan.action === "replace"
    ? existing
    : await prisma.agentToolFile.create({ data: { name: req.name, isFolder: false, ...data } });
  const dest = agentToolFilePath(row);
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
      await prisma.agentToolFile.delete({ where: { id: row.id } }).catch(() => {});
      await removeTree(path.join(getAgentToolFilesDir(), row.id));
    }
    return { ok: false, status: 500, error: `couldn't store it: ${err instanceof Error ? err.message : String(err)}` };
  }
  const file = plan.action === "replace" ? await prisma.agentToolFile.update({ where: { id: row.id }, data }) : row;
  return { ok: true, value: { file, replaced: plan.action === "replace" } };
}

/** Edits an item's name, description or workloads (PATCH /api/files/[id]). */
export async function updateAgentToolFile(
  prisma: PrismaLike,
  id: string,
  body: { name?: unknown; description?: unknown; workloads?: unknown },
): Promise<AgentToolFileResult<AgentToolFileLike>> {
  const existing = await prisma.agentToolFile.findUnique({ where: { id } });
  if (!existing) return { ok: false, status: 404, error: "Not found." };
  const fields = parseAgentToolFields(body);
  if (!fields.ok) return { ok: false, status: 400, error: fields.error };
  const { name } = fields.value;
  if (name && name !== existing.name) {
    if (await nameTaken(prisma, name, id)) return { ok: false, status: 409, error: `Agent tools already has something called ${name}.` };
    await fsp.rename(agentToolFilePath(existing), agentToolFilePath({ id, name }));
  }
  const row = await prisma.agentToolFile.update({ where: { id }, data: fields.value });
  return { ok: true, value: row };
}

export async function deleteAgentToolFile(prisma: PrismaLike, id: string): Promise<boolean> {
  const existing = await prisma.agentToolFile.findUnique({ where: { id } });
  if (!existing) return false;
  await prisma.agentToolFile.delete({ where: { id } });
  await removeTree(path.join(getAgentToolFilesDir(), id));
  return true;
}

/** Items whose bytes are actually on this machine's disk (a worker on another host may not share the volume). */
export function presentOnDisk<T extends AgentToolFileLike>(files: T[], dir: string = getAgentToolFilesDir()): T[] {
  return files.filter((f) => fs.existsSync(agentToolFilePath(f, dir)));
}

/**
 * Resolves `rel` (path segments) inside an item's folder, refusing anything that escapes it.
 * Returns null for a bad path.
 */
export function resolveInsideItem(file: Pick<AgentToolFileLike, "id" | "name">, rel: string[], dir: string = getAgentToolFilesDir()): string | null {
  if (rel.some((s) => !s || s === "." || s === ".." || s.includes("/") || s.includes("\\") || s.includes("\0"))) return null;
  const root = agentToolFilePath(file, dir);
  const p = path.join(root, ...rel);
  return p === root || p.startsWith(root + path.sep) ? p : null;
}

export interface FolderChild {
  name: string;
  isFolder: boolean;
  size: number | null;
  mtime: Date;
}

/** The children of a folder inside an item, folders first then by name; null when it isn't a folder. */
export async function listItemFolder(abs: string): Promise<FolderChild[] | null> {
  const st = await fsp.stat(abs).catch(() => null);
  if (!st?.isDirectory()) return null;
  const out: FolderChild[] = [];
  for (const d of await fsp.readdir(abs, { withFileTypes: true })) {
    if (!d.isFile() && !d.isDirectory()) continue;
    const cst = await fsp.stat(path.join(abs, d.name)).catch(() => null);
    if (!cst) continue;
    out.push({ name: d.name, isFolder: cst.isDirectory(), size: cst.isDirectory() ? null : cst.size, mtime: cst.mtime });
  }
  return out.sort((a, b) => (a.isFolder === b.isFolder ? a.name.localeCompare(b.name) : a.isFolder ? -1 : 1));
}

// ---------------------------------------------------------------------------------------------
// The old Library → Agent tools. Run on app and worker startup; idempotent, and safe if both
// run at once or on hosts that don't share a volume:
//  1. rows: every LibraryFile becomes an AgentToolFile with the same id (description, workloads,
//     saved-by task, access and creation times kept), then the LibraryFile row is deleted;
//  2. disk (per host): every <attachments>/library/<id>/ folder is moved to
//     <attachments>/agent-tools/<id>/, then the emptied library folder is replaced by a symlink
//     to agent-tools so absolute paths written into old skills or prompts still resolve.

export interface LibraryMigrationResult {
  rows: number;
  folders: number;
  linked: boolean;
}

export async function migrateLibraryToAgentTools(
  prisma: PrismaLike,
  dirs: { library?: string; agentTools?: string } = {},
): Promise<LibraryMigrationResult> {
  const libraryDir = dirs.library ?? getLegacyLibraryDir();
  const agentToolsDir = dirs.agentTools ?? getAgentToolFilesDir();
  const result: LibraryMigrationResult = { rows: 0, folders: 0, linked: false };

  // 1. Rows.
  const legacy: LegacyLibraryRow[] = prisma.libraryFile ? await prisma.libraryFile.findMany({ orderBy: { createdAt: "asc" } }) : [];
  for (const row of legacy) {
    const already = await prisma.agentToolFile.findUnique({ where: { id: row.id } });
    if (!already) {
      const taken = new Set<string>(
        (await prisma.agentToolFile.findMany({ select: { name: true } })).map((r: { name: string }) => r.name),
      );
      const data = libraryRowToAgentToolFile(row, taken);
      try {
        await prisma.agentToolFile.create({ data });
        result.rows++;
      } catch (err) {
        // Another process migrated it first: fine. Anything else: keep the Library row for next time.
        if (!(await prisma.agentToolFile.findUnique({ where: { id: row.id } }))) throw err;
      }
      if (data.name !== row.name) {
        for (const base of [libraryDir, agentToolsDir]) {
          await fsp.rename(path.join(base, row.id, row.name), path.join(base, row.id, data.name)).catch(() => {});
        }
      }
    }
    await prisma.libraryFile.deleteMany({ where: { id: row.id } });
  }

  // 2. Disk.
  const lst = await fsp.lstat(libraryDir).catch(() => null);
  if (lst && lst.isDirectory() && !lst.isSymbolicLink()) {
    await fsp.mkdir(agentToolsDir, { recursive: true });
    for (const d of await fsp.readdir(libraryDir, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const dest = path.join(agentToolsDir, d.name);
      if (fs.existsSync(dest)) continue; // already moved (or a clash): leave the source for a human
      try {
        await fsp.rename(path.join(libraryDir, d.name), dest);
        result.folders++;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; // moved by another process
      }
    }
    const left = await fsp.readdir(libraryDir).catch(() => ["?"]);
    if (left.length === 0) {
      await fsp.rmdir(libraryDir).catch(() => {});
      try {
        await fsp.symlink(path.relative(path.dirname(libraryDir), agentToolsDir), libraryDir, "dir");
        result.linked = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
    }
  }
  return result;
}

/** migrateLibraryToAgentTools() for startup: logs what moved, never throws. */
export async function migrateLibraryOnStartup(prisma: PrismaLike, log: (msg: string) => void = console.log): Promise<void> {
  try {
    const r = await migrateLibraryToAgentTools(prisma);
    if (r.rows || r.folders) log(`[agent-tools] moved ${r.rows} Library file record(s) and ${r.folders} folder(s) into Agent tools`);
  } catch (err) {
    log(`[agent-tools] couldn't move the old Library into Agent tools yet: ${err instanceof Error ? err.message : String(err)}`);
  }
}
