/**
 * The only place Task rows are deleted (guarded by task-delete-store.test.ts). In one transaction it
 * keeps a record of each agent-owned task (agent-history.ts), unlinks what pointed at the tasks and
 * deletes them. Callers still release workspaces, uploads and outputs (task-cleanup-store.ts).
 * Takes the Prisma client because the app and the worker have their own.
 */
import { HISTORY_MAX_AGE_DAYS, planHistoryPrune, recordOfTask, type AgentTaskRow, type PrunableRecord } from "./agent-history";

/* eslint-disable @typescript-eslint/no-explicit-any */
type PrismaLike = any;

/** SQLite caps the parameters of one statement, and "delete all" can be thousands of tasks. */
const CHUNK = 200;
const TX_OPTIONS = { maxWait: 15_000, timeout: 60_000 };

const RECORD_SELECT = {
  id: true, agentId: true, labels: true, title: true, status: true, reviewStatus: true, prUrl: true, prUrls: true,
  changeRequestCount: true, inputTokens: true, outputTokens: true, cacheCreationTokens: true, estimatedCost: true,
  createdAt: true, updatedAt: true,
} as const;

export async function deleteTaskRows(prisma: PrismaLike, ids: readonly string[]): Promise<number> {
  let count = 0;
  for (let i = 0; i < ids.length; i += CHUNK) {
    const chunk = ids.slice(i, i + CHUNK);
    count += await prisma.$transaction(async (tx: PrismaLike) => {
      const owned: (AgentTaskRow & { agentId: string })[] = await tx.task.findMany({ where: { id: { in: chunk }, agentId: { not: null } }, select: RECORD_SELECT });
      for (const t of owned) {
        const last = await tx.taskLog.findFirst({ where: { taskId: t.id, level: "info" }, orderBy: { createdAt: "desc" }, select: { content: true } });
        await tx.agentTaskRecord.create({ data: recordOfTask(t, last?.content?.replace(/## Test Plan[\s\S]*/i, "") ?? null) });
      }
      // Unlinked explicitly: SQLite's own SET NULL misbehaves under the better-sqlite3 adapter.
      await tx.task.updateMany({ where: { recurringTemplateId: { in: chunk } }, data: { recurringTemplateId: null } });
      await tx.task.updateMany({ where: { dependsOnTaskId: { in: chunk } }, data: { dependsOnTaskId: null } });
      return (await tx.task.deleteMany({ where: { id: { in: chunk } } })).count;
    }, TX_OPTIONS);
  }
  return count;
}

/** Forgets records past the age and count limits, adding their usage to the agent's running total. */
export async function pruneAgentHistory(prisma: PrismaLike, now: Date = new Date()): Promise<number> {
  const agents: { agentId: string }[] = await prisma.agentTaskRecord.groupBy({ by: ["agentId"] });
  let removed = 0;
  for (const { agentId } of agents) {
    removed += await prisma.$transaction(async (tx: PrismaLike) => {
      const rows: PrunableRecord[] = await tx.agentTaskRecord.findMany({
        where: { agentId },
        select: { taskId: true, inputTokens: true, outputTokens: true, cacheCreationTokens: true, estimatedCost: true, taskCreatedAt: true, taskUpdatedAt: true },
      });
      const plan = planHistoryPrune(rows, now);
      if (plan.taskIds.length === 0) return 0;
      for (let i = 0; i < plan.taskIds.length; i += CHUNK) {
        await tx.agentTaskRecord.deleteMany({ where: { taskId: { in: plan.taskIds.slice(i, i + CHUNK) } } });
      }
      await tx.agent.update({ where: { id: agentId }, data: { expiredTaskTokens: { increment: plan.tokens }, expiredTaskCost: { increment: plan.cost } } });
      return plan.taskIds.length;
    }, TX_OPTIONS);
  }
  if (removed > 0) console.log(`Cleanup: forgot ${removed} deleted agent task(s) past the history limit (${HISTORY_MAX_AGE_DAYS} days)`);
  return removed;
}
