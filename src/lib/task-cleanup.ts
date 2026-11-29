// What deleting a task cleans up, and the sweeps that catch whatever a delete missed: the pure
// half (the DB/disk half is src/lib/task-cleanup-store.ts).
//
//  - Image attachments (pasted / dropped / seeded from a Files folder) live as
//    `<uuid>.<ext>` files directly in the attachments dir and are referenced only from
//    `Task.attachments`. A task delete removes the ones no remaining task references (a
//    recurring run or a subtask can share them); the cleanup sweep removes any left over
//    after a grace period (attachments uploaded by a new-task form that was never submitted).
//  - Output files: a task's outputs are kept by default (Files → Task outputs). The delete
//    dialogs can delete them with the task, and Files → Task outputs can clean up the outputs
//    of tasks that were already deleted. Either way protected files — and every folder above a
//    protected file — stay (computeDeletableFileIds()).
//  - Output bytes: large outputs are stored on disk under the task-files dir (File.diskPath).
//    Deleting a File row never removed them, so the sweep deletes any file there that no
//    File row references.
import path from "path";
import { computeDeletableFileIds } from "./file-cleanup";

/** How long an unreferenced attachment / task-files file is kept before a sweep removes it. */
export const ORPHAN_FILE_GRACE_MS = 24 * 60 * 60 * 1000;
/**
 * Grace for output bytes: they're written just before their File row is created, so only
 * a file that's been unreferenced for a while is an orphan.
 */
export const ORPHAN_TASK_FILE_GRACE_MS = 60 * 60 * 1000;

/** The names the attachment upload routes give files (`randomUUID().<ext>`). */
const ATTACHMENT_FILE_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[A-Za-z0-9]{1,10}$/i;

export function isAttachmentFileName(name: string): boolean {
  return ATTACHMENT_FILE_NAME.test(name);
}

/** File names (in the attachments dir) a `Task.attachments` JSON value refers to. */
export function attachmentFileNamesIn(value: string | null | undefined): string[] {
  if (!value) return [];
  let raw: unknown;
  try { raw = JSON.parse(value); } catch { return []; }
  if (!Array.isArray(raw)) return [];
  const names: string[] = [];
  for (const att of raw) {
    if (!att || typeof att !== "object") continue;
    const p = (att as { path?: unknown }).path;
    if (typeof p !== "string" || !p) continue;
    // The recorded path is absolute and may be from another container — only the name counts.
    const name = path.basename(p.replace(/\\/g, "/"));
    if (isAttachmentFileName(name)) names.push(name);
  }
  return names;
}

export interface DiskEntry {
  /** Attachments: the file name. Task files: the path relative to the task-files dir. */
  name: string;
  /** The later of mtime and ctime (a hard link or copy that kept an old mtime still counts as new). */
  changedMs: number;
}

/** Attachment files nothing references, old enough to remove. Anything not named like an attachment is left alone. */
export function selectOrphanAttachments(files: readonly DiskEntry[], referenced: ReadonlySet<string>, now: number, graceMs = ORPHAN_FILE_GRACE_MS): string[] {
  return files
    .filter((f) => isAttachmentFileName(f.name) && !referenced.has(f.name) && now - f.changedMs >= graceMs)
    .map((f) => f.name);
}

/** Normalizes a File.diskPath for comparison with a path found on disk. */
export function normalizeDiskPath(diskPath: string): string {
  return path.posix.normalize(diskPath.replace(/\\/g, "/")).replace(/^\/+/, "");
}

/** Files under the task-files dir no File row references, old enough to remove. */
export function selectOrphanTaskFiles(files: readonly DiskEntry[], referenced: ReadonlySet<string>, now: number, graceMs = ORPHAN_TASK_FILE_GRACE_MS): string[] {
  return files
    .filter((f) => !referenced.has(normalizeDiskPath(f.name)) && now - f.changedMs >= graceMs)
    .map((f) => f.name);
}

export interface OutputFileNode {
  id: string;
  parentId: string | null;
  protected: boolean;
  isFolder: boolean;
  size: number | null;
  createdAt: Date;
}

export interface OutputDeletionPlan {
  /** Rows to delete (deleting a folder cascades to its children, which are listed too). */
  ids: string[];
  /** Files (not folders) that will go, and their total size. */
  files: number;
  bytes: number;
  /** Files under the roots that stay because they, or a folder above them, are protected. */
  keptProtected: number;
}

/**
 * What deleting the subtrees under `rootIds` removes, keeping protected files and every
 * folder that holds one. `all` is every File row, so a protected folder above a root (an
 * output folder the user moved into a protected folder) is seen too.
 */
export function planOutputDeletion(all: readonly OutputFileNode[], rootIds: Iterable<string>): OutputDeletionPlan {
  const childrenOf = new Map<string, OutputFileNode[]>();
  for (const f of all) {
    if (!f.parentId) continue;
    const list = childrenOf.get(f.parentId);
    if (list) list.push(f);
    else childrenOf.set(f.parentId, [f]);
  }
  const byId = new Map(all.map((f) => [f.id, f]));
  const inScope = new Set<string>();
  const stack = [...rootIds].filter((id) => byId.has(id));
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (inScope.has(id)) continue;
    inScope.add(id);
    for (const child of childrenOf.get(id) ?? []) stack.push(child.id);
  }
  // Ages don't matter here: the cutoff is "now and later".
  const deletable = new Set(computeDeletableFileIds(all as OutputFileNode[], new Date(8.64e15)).filter((id) => inScope.has(id)));
  let files = 0;
  let bytes = 0;
  let keptProtected = 0;
  for (const id of inScope) {
    const f = byId.get(id)!;
    if (f.isFolder) continue;
    if (deletable.has(id)) {
      files++;
      bytes += f.size ?? 0;
    } else {
      keptProtected++;
    }
  }
  return { ids: [...deletable], files, bytes, keptProtected };
}

/** The bulk "delete all failed/killed/…" choices (TaskList's menu). */
export const DELETE_BY_STATUS_CHOICES = ["all", "failed", "killed", "completed", "no_changes", "timedout"] as const;
export type DeleteByStatusChoice = (typeof DELETE_BY_STATUS_CHOICES)[number];

export function isDeleteByStatusChoice(value: unknown): value is DeleteByStatusChoice {
  return typeof value === "string" && (DELETE_BY_STATUS_CHOICES as readonly string[]).includes(value);
}

/** The task filter a bulk delete by status applies (recurring templates are never included). */
export function deleteByStatusWhere(status: DeleteByStatusChoice): { isRecurringTemplate: false; status?: string } {
  return status === "all" ? { isRecurringTemplate: false } : { isRecurringTemplate: false, status };
}
