import { deleteTaskRows, pruneAgentHistory } from "./task-delete-store";
import { cleanWorkspace } from "./workspace";
import { sweepOrphanUploads } from "./local-uploads";
import { releaseTaskResources, resourcesOfTasks, sweepOrphanAttachments, sweepOrphanTaskFiles } from "./task-cleanup-store";
import { sweepUnsentAttachments } from "./assistant-attachments-store";
import { getAppHost, getNotificationSettings, sendFileDeletionNotification } from "./notifications";
import { TERMINAL_STATUSES, parseRetentionScope, selectTasksForCleanup } from "./task-retention";

const DEFAULT_RETENTION_DAYS = 3;
const DEFAULT_FILE_RETENTION_DAYS = 30;
// task_history entries record what an agent did on a past run and go stale
// quickly (the codebase moves on). design_spec entries represent intentional
// architectural decisions and are exempt from this TTL.
const DEFAULT_KNOWLEDGE_TTL_DAYS = 60;

// The protected-aware File tree rule lives in its own pure module (shared with task deletes).
export { computeDeletableFileIds, type FileCleanupNode } from "./file-cleanup";
import { computeDeletableFileIds } from "./file-cleanup";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function runCleanup(prisma: any): Promise<{ deleted: number }> {
  const [setting, scopeSetting, fileSetting, knowledgeTtlSetting] = await Promise.all([
    prisma.setting.findUnique({ where: { key: "task_retention_days" } }),
    prisma.setting.findUnique({ where: { key: "task_retention_scope" } }),
    prisma.setting.findUnique({ where: { key: "file_retention_days" } }),
    prisma.setting.findUnique({ where: { key: "knowledge_ttl_days" } }),
  ]);

  const retentionDays = setting?.value ? parseInt(setting.value, 10) : DEFAULT_RETENTION_DAYS;
  const retentionScope = parseRetentionScope(scopeSetting?.value);
  const fileRetentionDays = fileSetting?.value ? parseInt(fileSetting.value, 10) : DEFAULT_FILE_RETENTION_DAYS;
  const knowledgeTtlDays = knowledgeTtlSetting?.value ? parseInt(knowledgeTtlSetting.value, 10) : DEFAULT_KNOWLEDGE_TTL_DAYS;

  let deleted = 0;

  // Clean up old tasks
  if (!isNaN(retentionDays) && retentionDays > 0) {
    const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);

    const tasks = await prisma.task.findMany({
      where: {
        isRecurringTemplate: false,
        status: { in: TERMINAL_STATUSES },
        updatedAt: { lt: cutoff },
      },
      select: { id: true, status: true, reviewStatus: true, prUrl: true, prUrls: true },
    });

    const ids = selectTasksForCleanup(tasks, retentionScope);
    if (ids.length > 0) {
      await Promise.all(ids.map((id: string) => cleanWorkspace(id)));
      const resources = await resourcesOfTasks(prisma, { id: { in: ids } });
      await deleteTaskRows(prisma, ids);
      await releaseTaskResources(prisma, resources);
      deleted += ids.length;
    }
  }

  try {
    await pruneAgentHistory(prisma);
  } catch (err) {
    console.error("Cleanup: failed to prune agents' history of deleted tasks", err);
  }

  // Clean up old File records — skipping anything protected (see
  // computeDeletableFileIds for why this needs the whole tree, not just a
  // simple age filter).
  if (!isNaN(fileRetentionDays) && fileRetentionDays > 0) {
    const fileCutoff = new Date(Date.now() - fileRetentionDays * 24 * 60 * 60 * 1000);
    const allFiles = await prisma.file.findMany({
      select: { id: true, name: true, parentId: true, protected: true, createdAt: true },
    });
    const deletableIds = computeDeletableFileIds(allFiles, fileCutoff);
    if (deletableIds.length > 0) {
      // Notify (with filenames) before the files are actually removed, since
      // once deleted there's nothing left to reference for the email.
      try {
        const byId = new Map<string, { id: string; name: string; parentId: string | null }>(
          allFiles.map((f: { id: string; name: string; parentId: string | null }) => [f.id, f])
        );
        const buildPath = (id: string): string => {
          const node = byId.get(id);
          if (!node) return id;
          const parentPath = node.parentId ? buildPath(node.parentId) : "";
          return parentPath ? `${parentPath}/${node.name}` : node.name;
        };
        const fileNames = deletableIds.map((id: string) => buildPath(id));

        const [notif, appHost] = await Promise.all([getNotificationSettings(prisma), getAppHost(prisma)]);
        const notifResult = await sendFileDeletionNotification(notif, fileNames, fileRetentionDays, appHost);
        if (!notifResult.sent) {
          console.log(`Cleanup: file deletion notification not sent — ${notifResult.reason}`);
        }
      } catch (err) {
        console.error("Cleanup: failed to send file deletion notification", err);
      }

      const result = await prisma.file.deleteMany({ where: { id: { in: deletableIds } } });
      if (result.count > 0) {
        console.log(`Cleanup: removed ${result.count} old file record(s)`);
      }
    }
  }

  // Expire stale task_history knowledge entries. design_spec entries represent
  // intentional architectural decisions and are not subject to this TTL —
  // only entries recording what an agent did on some past run go stale.
  if (!isNaN(knowledgeTtlDays) && knowledgeTtlDays > 0) {
    const knowledgeCutoff = new Date(Date.now() - knowledgeTtlDays * 24 * 60 * 60 * 1000);
    const result = await prisma.knowledgeEntry.deleteMany({
      where: {
        type: "task_history",
        updatedAt: { lt: knowledgeCutoff },
      },
    });
    if (result.count > 0) {
      console.log(`Cleanup: removed ${result.count} stale knowledge entr${result.count === 1 ? "y" : "ies"}`);
    }
  }

  // Uploaded input files no task references any more (abandoned forms, files removed
  // from a task while editing it) — see src/lib/local-uploads.ts.
  try {
    const removed = await sweepOrphanUploads(prisma);
    if (removed > 0) console.log(`Cleanup: removed ${removed} unused uploaded file(s)`);
  } catch (err) {
    console.error("Cleanup: failed to sweep uploaded files", err);
  }
  // Image attachments no task references (forms never submitted, tasks deleted before this
  // was cleaned up on delete) and output bytes whose File row is gone — src/lib/task-cleanup.ts.
  try {
    const attachments = await sweepOrphanAttachments(prisma);
    if (attachments > 0) console.log(`Cleanup: removed ${attachments} unused image attachment(s)`);
    const chatFiles = await sweepUnsentAttachments();
    if (chatFiles > 0) console.log(`Cleanup: removed ${chatFiles} chat attachment(s) that were never sent`);
    const taskFiles = await sweepOrphanTaskFiles(prisma);
    if (taskFiles > 0) console.log(`Cleanup: removed ${taskFiles} deleted output file(s) from disk`);
  } catch (err) {
    console.error("Cleanup: failed to sweep attachments / output files", err);
  }

  return { deleted };
}
