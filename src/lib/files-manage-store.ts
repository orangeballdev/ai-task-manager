// Deleting, moving and renaming in the Files section — the rules and writes shared by the
// Files page (/api/files/[id], /api/files/bulk), the public API (DELETE/PATCH /api/v1/files)
// and MCP (delete_file, move_file).
//
// deleteFileRows() and checkMoveOrRename() are what the Files page's routes call. The API and
// MCP go through deleteFilesTarget() / moveFilesTarget(), which add the guards an unattended
// client needs on top: nothing protected (or holding something protected) is deleted, and a
// folder with anything in it is only deleted with `recursive`.
import { prisma } from "@/lib/db";
import { isVirtualFolderId } from "@/lib/file-tree";
import { removeAgentToolEntry } from "@/lib/agent-tool-entries";
import { sweepOrphanTaskFilesInBackground } from "@/lib/task-cleanup-store";
import { joinFilesPath } from "@/lib/files-browse";
import { resolveFilesTarget, type FilesTarget } from "@/lib/files-browse-store";
import { resolveWriteFolder } from "@/lib/files-write-store";
import { cleanEntryName } from "@/lib/files-write";
import type { UploadResult } from "@/lib/local-uploads";

/** Most deleted paths a delete result lists (the count is always exact). */
export const MAX_REPORTED_PATHS = 200;
/** Biggest folder tree the API/MCP delete in one go. */
export const MAX_RECURSIVE_DELETE = 20000;

/**
 * Deletes File rows (a folder takes everything inside it with it, by cascade) and then sweeps
 * the on-disk bytes no row points at any more. Returns how many of `ids` were deleted.
 */
export async function deleteFileRows(ids: string[]): Promise<number> {
  if (ids.length === 0) return 0;
  const result = await prisma.file.deleteMany({ where: { id: { in: ids } } });
  // Large outputs keep their bytes on disk; remove the ones no row points at any more.
  sweepOrphanTaskFilesInBackground(prisma);
  return result.count;
}

/** Ancestors of `folderId`, itself included (top level last). */
async function ancestorIds(folderId: string): Promise<Set<string>> {
  const seen = new Set<string>();
  let current: string | null = folderId;
  while (current && !seen.has(current)) {
    seen.add(current);
    const row: { parentId: string | null } | null = await prisma.file.findUnique({ where: { id: current }, select: { parentId: true } });
    current = row?.parentId ?? null;
  }
  return seen;
}

/**
 * Whether row `id` may get `name` and/or move under `parentId` (null = the top level): the
 * destination must be a real folder that isn't the row itself or inside it, and the final
 * name must be free there. The same rules as the Files page's rename and move.
 */
export async function checkMoveOrRename(
  id: string,
  change: { name?: string; parentId?: string | null },
): Promise<UploadResult<{ name: string; parentId: string | null }>> {
  const { parentId } = change;
  if (isVirtualFolderId(parentId)) return { ok: false, status: 400, error: "Files can't be added to Task outputs or Agent tools. Pick another folder." };
  if (parentId !== undefined && parentId !== null) {
    if (parentId === id || (await ancestorIds(parentId)).has(id)) return { ok: false, status: 400, error: "Cannot move a folder into itself" };
    const parent = await prisma.file.findUnique({ where: { id: parentId }, select: { isFolder: true } });
    if (!parent?.isFolder) return { ok: false, status: 404, error: "Destination folder not found" };
  }
  const current = await prisma.file.findUnique({ where: { id }, select: { name: true, parentId: true } });
  if (!current) return { ok: false, status: 404, error: "Not found" };
  const finalName = change.name !== undefined ? change.name.trim() : current.name;
  const finalParentId = parentId !== undefined ? parentId : current.parentId;
  if (change.name !== undefined || parentId !== undefined) {
    const clash = await prisma.file.findFirst({ where: { id: { not: id }, parentId: finalParentId, name: finalName }, select: { id: true } });
    if (clash) return { ok: false, status: 409, error: "An item with that name already exists here" };
  }
  return { ok: true, value: { name: finalName, parentId: finalParentId } };
}

// ── API / MCP ─────────────────────────────────────────────────────────────────────────

export interface DeleteReport {
  /** What was asked for, as Files shows it. */
  path: string;
  type: "file" | "folder";
  /** Everything removed: the item itself plus, for a folder, all it held. */
  deletedCount: number;
  /** Paths removed (the item first, then its contents breadth-first), capped at MAX_REPORTED_PATHS. */
  deletedPaths: string[];
  deletedPathsTruncated?: true;
}

const SYSTEM_REFUSAL: Record<string, string> = {
  root: "The top level of Files can't be deleted.",
  "task-outputs": "'Task outputs' is a system folder and can't be deleted. Delete a run's folder inside it instead.",
  "agent-tools": "'Agent tools' is a system folder and can't be deleted.",
  library: "'Agent tools/Library' is a system folder and can't be deleted. Delete a Library file inside it instead.",
};

/**
 * Deletes what `target` names, for the API and MCP. Refuses the system folders (top level,
 * Task outputs, Agent tools, Library), Agent tools downloads and packages (managed in Settings),
 * protected items and folders holding a protected item, and non-empty folders unless `recursive`.
 * Library files are removed like the Files page removes them.
 */
export async function deleteFilesTarget(target: FilesTarget, opts: { recursive?: boolean } = {}): Promise<UploadResult<DeleteReport>> {
  if (target.kind in SYSTEM_REFUSAL) return { ok: false, status: 400, error: SYSTEM_REFUSAL[target.kind] };

  if (target.kind === "agent-tool") {
    if (target.entry.agentTool.kind !== "library") {
      return {
        ok: false,
        status: 400,
        error: `'${target.path}' is a plugin download or approved package, not a file. Remove it from Files → Agent tools or Settings in the app.`,
      };
    }
    const r = await removeAgentToolEntry(prisma, target.entry.id);
    if (!r.ok) return { ok: false, status: r.status, error: r.error };
    return { ok: true, value: { path: target.path, type: "file", deletedCount: 1, deletedPaths: [target.path] } };
  }
  if (target.kind !== "row") return { ok: false, status: 400, error: `'${target.path}' can't be deleted.` };

  const { row } = target;
  if (row.protected) {
    return { ok: false, status: 409, error: `'${target.path}' is protected. It has to be unprotected in the Files page before it can be deleted.` };
  }
  const paths = [target.path];
  const ids = [row.id];
  if (row.isFolder) {
    // Walk everything inside, breadth-first, so the report can list it and protected items are found.
    let frontier = new Map<string, string>([[row.id, target.path]]);
    while (frontier.size > 0) {
      const children: { id: string; name: string; isFolder: boolean; parentId: string | null; protected: boolean }[] = await prisma.file.findMany({
        where: { parentId: { in: [...frontier.keys()] } },
        select: { id: true, name: true, isFolder: true, parentId: true, protected: true },
        orderBy: [{ isFolder: "desc" }, { name: "asc" }],
      });
      if (children.length > 0 && !opts.recursive) {
        return {
          ok: false,
          status: 409,
          error: `'${target.path}' isn't empty (it holds ${children.length} item${children.length === 1 ? "" : "s"} directly). Pass recursive: true to delete it with everything inside — confirm with the user first.`,
        };
      }
      const next = new Map<string, string>();
      for (const c of children) {
        const p = joinFilesPath(frontier.get(c.parentId!)!, c.name);
        if (c.protected) {
          return { ok: false, status: 409, error: `'${target.path}' holds a protected item ('${p}'), so it can't be deleted. Unprotect it in the Files page, or delete the other items one by one.` };
        }
        ids.push(c.id);
        paths.push(p);
        if (c.isFolder) next.set(c.id, p);
      }
      if (ids.length > MAX_RECURSIVE_DELETE) {
        return { ok: false, status: 400, error: `'${target.path}' holds more than ${MAX_RECURSIVE_DELETE} items. Delete its subfolders one at a time, or use the Files page.` };
      }
      frontier = next;
    }
  }

  // Deleting the item cascades to everything inside it.
  const deleted = await deleteFileRows([row.id]);
  if (deleted === 0) return { ok: false, status: 404, error: `'${target.path}' no longer exists.` };
  return {
    ok: true,
    value: {
      path: target.path,
      type: row.isFolder ? "folder" : "file",
      deletedCount: ids.length,
      deletedPaths: paths.slice(0, MAX_REPORTED_PATHS),
      ...(paths.length > MAX_REPORTED_PATHS && { deletedPathsTruncated: true as const }),
    },
  };
}

export interface MoveReport {
  id: string;
  type: "file" | "folder";
  from: string;
  path: string;
}

/**
 * Renames and/or moves a file or folder of the user's (or a task output folder), for the API
 * and MCP. `name` renames it; `toFolderId`/`toFolderPath` move it (a missing path is made, ""
 * is the top level); leaving both destination fields out keeps it where it is.
 */
export async function moveFilesTarget(
  target: FilesTarget,
  change: { name?: unknown; toFolderId?: unknown; toFolderPath?: unknown },
): Promise<UploadResult<MoveReport>> {
  if (target.kind in SYSTEM_REFUSAL) return { ok: false, status: 400, error: `'${target.path || "The top level"}' is a system folder and can't be moved or renamed.` };
  if (target.kind !== "row") return { ok: false, status: 400, error: `'${target.path}' is in Agent tools, which can't be moved or renamed.` };

  let name: string | undefined;
  if (change.name !== undefined && change.name !== null) {
    const clean = cleanEntryName(change.name);
    if (!clean) return { ok: false, status: 400, error: `'${String(change.name)}' isn't a usable name (no '/' or '\\', not '.' or '..').` };
    name = clean;
  }
  const moving = (typeof change.toFolderId === "string" && change.toFolderId.trim() !== "") || typeof change.toFolderPath === "string";
  if (name === undefined && !moving) return { ok: false, status: 400, error: "Give a new 'name', a destination ('toFolderPath' or 'toFolderId'), or both." };

  let parentId: string | null | undefined;
  let destPath = "";
  if (moving) {
    const dest = await resolveWriteFolder({ folderId: change.toFolderId, folderPath: change.toFolderPath });
    if (!dest.ok) return dest;
    parentId = dest.value.id;
    destPath = dest.value.path;
  }

  const { row } = target;
  const checked = await checkMoveOrRename(row.id, { name, parentId });
  if (!checked.ok) return checked;
  await prisma.file.update({ where: { id: row.id }, data: { name: checked.value.name, parentId: checked.value.parentId } });

  const moved = await resolveFilesTarget({ id: row.id });
  const fallback = joinFilesPath(moving ? destPath : target.path.slice(0, Math.max(0, target.path.lastIndexOf("/"))), checked.value.name);
  const newPath = moved.ok ? moved.value.path : fallback;
  return { ok: true, value: { id: row.id, type: row.isFolder ? "folder" : "file", from: target.path, path: newPath } };
}
