// What deleting a task cleans up: the DB/disk half (rules: src/lib/task-cleanup.ts).
//
// Every task-delete path does the same three things:
//
//   const resources = await resourcesOfTasks(prisma, where);   // before deleting
//   const outputs = deleteOutputs ? await planTaskOutputDeletion(prisma, ids) : null;
//   …delete the tasks…
//   releaseTaskResourcesInBackground(prisma, resources, outputs); // after
//
// i.e. uploaded inputs and image attachments no remaining task uses are removed, and — only
// when asked — the tasks' output files too (protected ones stay). Called from the app's
// routes and the worker's cleanup, which have different Prisma clients.
import fs from "fs";
import fsp from "fs/promises";
import path from "path";
import { getAttachmentsDir } from "./attachments";
import { releaseUploads, uploadIdsOfTasks } from "./local-uploads";
import { getTaskFilesDir } from "./task-files";
import {
  attachmentFileNamesIn,
  isAttachmentFileName,
  normalizeDiskPath,
  planOutputDeletion,
  selectOrphanAttachments,
  selectOrphanTaskFiles,
  type DiskEntry,
  type OutputDeletionPlan,
  type OutputFileNode,
} from "./task-cleanup";

/* eslint-disable @typescript-eslint/no-explicit-any */
type PrismaLike = any;

export interface TaskResources {
  uploads: string[];
  attachments: string[];
}

const HAS_ATTACHMENTS = { attachments: { not: null } };

/** Uploads and attachment files the tasks matching `where` use — read before deleting them. */
export async function resourcesOfTasks(prisma: PrismaLike, where: object): Promise<TaskResources> {
  const [uploads, rows] = await Promise.all([
    uploadIdsOfTasks(prisma, where),
    prisma.task.findMany({ where: { AND: [where, HAS_ATTACHMENTS] }, select: { attachments: true } }) as Promise<{ attachments: string | null }[]>,
  ]);
  return { uploads, attachments: [...new Set(rows.flatMap((r) => attachmentFileNamesIn(r.attachments)))] };
}

async function referencedAttachments(prisma: PrismaLike): Promise<Set<string>> {
  const rows: { attachments: string | null }[] = await prisma.task.findMany({ where: HAS_ATTACHMENTS, select: { attachments: true } });
  return new Set(rows.flatMap((r) => attachmentFileNamesIn(r.attachments)));
}

/** Deletes the given attachment files unless a remaining task still references them. */
export async function releaseAttachments(prisma: PrismaLike, names: string[]): Promise<number> {
  if (names.length === 0) return 0;
  const referenced = await referencedAttachments(prisma);
  const dir = getAttachmentsDir();
  let removed = 0;
  for (const name of names) {
    if (!isAttachmentFileName(name) || referenced.has(name)) continue;
    try {
      await fsp.unlink(path.join(dir, name));
      removed++;
    } catch { /* already gone */ }
  }
  return removed;
}

/** Attachment files no task references, after the grace period. Returns how many were removed. */
export async function sweepOrphanAttachments(prisma: PrismaLike, now: number = Date.now()): Promise<number> {
  const dir = getAttachmentsDir();
  let names: string[];
  try { names = await fsp.readdir(dir); } catch { return 0; }
  const files: DiskEntry[] = [];
  for (const name of names) {
    if (!isAttachmentFileName(name)) continue;
    try {
      const st = await fsp.stat(path.join(dir, name));
      if (st.isFile()) files.push({ name, changedMs: Math.max(st.mtimeMs, st.ctimeMs) });
    } catch { /* gone already */ }
  }
  if (files.length === 0) return 0;
  const orphans = selectOrphanAttachments(files, await referencedAttachments(prisma), now);
  for (const name of orphans) {
    try { await fsp.unlink(path.join(dir, name)); } catch { /* gone already */ }
  }
  return orphans.length;
}

async function walkFiles(root: string, rel: string, out: DiskEntry[]): Promise<void> {
  let entries: fs.Dirent[];
  try { entries = await fsp.readdir(path.join(root, rel), { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const childRel = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) {
      await walkFiles(root, childRel, out);
    } else if (e.isFile()) {
      try {
        const st = await fsp.stat(path.join(root, childRel));
        out.push({ name: childRel, changedMs: Math.max(st.mtimeMs, st.ctimeMs) });
      } catch { /* gone already */ }
    }
  }
}

/** Removes empty directories under `root` (not `root` itself), deepest first. */
async function pruneEmptyDirs(root: string, rel = ""): Promise<boolean> {
  let entries: fs.Dirent[];
  try { entries = await fsp.readdir(path.join(root, rel), { withFileTypes: true }); } catch { return false; }
  let empty = true;
  for (const e of entries) {
    if (e.isDirectory() && (await pruneEmptyDirs(root, rel ? `${rel}/${e.name}` : e.name))) continue;
    empty = false;
  }
  if (empty && rel) {
    try { await fsp.rmdir(path.join(root, rel)); } catch { return false; }
  }
  return empty;
}

/**
 * Output bytes on disk (the task-files dir) that no File row references any more — left
 * behind whenever a File row is deleted. Returns how many files were removed.
 */
export async function sweepOrphanTaskFiles(prisma: PrismaLike, now: number = Date.now()): Promise<number> {
  const root = getTaskFilesDir();
  if (!fs.existsSync(root)) return 0;
  const files: DiskEntry[] = [];
  await walkFiles(root, "", files);
  if (files.length > 0) {
    const rows: { diskPath: string | null }[] = await prisma.file.findMany({ where: { diskPath: { not: null } }, select: { diskPath: true } });
    const referenced = new Set(rows.map((r) => normalizeDiskPath(r.diskPath!)));
    const orphans = selectOrphanTaskFiles(files, referenced, now);
    for (const rel of orphans) {
      try { await fsp.unlink(path.join(root, rel)); } catch { /* gone already */ }
    }
    await pruneEmptyDirs(root);
    return orphans.length;
  }
  await pruneEmptyDirs(root);
  return 0;
}

/** sweepOrphanTaskFiles() after a File delete, without holding up the response. */
export function sweepOrphanTaskFilesInBackground(prisma: PrismaLike): void {
  sweepOrphanTaskFiles(prisma).catch((err) => console.error("Failed to remove deleted files from disk:", err));
}

const OUTPUT_NODE_SELECT = { id: true, parentId: true, protected: true, isFolder: true, size: true, createdAt: true, taskId: true, taskOutput: true } as const;
type OutputRow = OutputFileNode & { taskId: string | null; taskOutput: boolean };

async function allFileNodes(prisma: PrismaLike): Promise<OutputRow[]> {
  return prisma.file.findMany({ select: OUTPUT_NODE_SELECT });
}

/** The top-most rows of each subtree in `rows` (a row whose parent isn't in `rows`). */
function topMost(rows: readonly OutputRow[]): string[] {
  const ids = new Set(rows.map((r) => r.id));
  return rows.filter((r) => !r.parentId || !ids.has(r.parentId)).map((r) => r.id);
}

/** What deleting these tasks' output files would remove (protected files stay). */
export async function planTaskOutputDeletion(prisma: PrismaLike, taskIds: string[]): Promise<OutputDeletionPlan> {
  if (taskIds.length === 0) return { ids: [], files: 0, bytes: 0, keptProtected: 0 };
  const all = await allFileNodes(prisma);
  const wanted = new Set(taskIds);
  return planOutputDeletion(all, topMost(all.filter((f) => f.taskId && wanted.has(f.taskId))));
}

/**
 * Output folders whose task was deleted (kept in Files → Task outputs, `taskId` nulled):
 * what cleaning them up would remove.
 */
export async function planDeletedTaskOutputsCleanup(prisma: PrismaLike): Promise<OutputDeletionPlan & { folders: number }> {
  const all = await allFileNodes(prisma);
  const roots = all.filter((f) => f.parentId === null && f.taskId === null && f.taskOutput).map((f) => f.id);
  return { ...planOutputDeletion(all, roots), folders: roots.length };
}

/** Deletes the rows of a plan, then their bytes on disk in the background. Returns how many rows went. */
export async function deleteOutputRows(prisma: PrismaLike, plan: Pick<OutputDeletionPlan, "ids">): Promise<number> {
  if (plan.ids.length === 0) return 0;
  const { count } = await prisma.file.deleteMany({ where: { id: { in: plan.ids } } });
  sweepOrphanTaskFilesInBackground(prisma);
  return count;
}

/** After the tasks are gone: uploads and attachments nothing uses any more. */
export async function releaseTaskResources(prisma: PrismaLike, resources: TaskResources): Promise<void> {
  await releaseUploads(prisma, resources.uploads);
  await releaseAttachments(prisma, resources.attachments);
}

/** releaseTaskResources() without holding up the response; failures are only logged. */
export function releaseTaskResourcesInBackground(prisma: PrismaLike, resources: TaskResources): void {
  if (resources.uploads.length === 0 && resources.attachments.length === 0) return;
  releaseTaskResources(prisma, resources).catch((err) => console.error("Failed to remove a deleted task's files:", err));
}
