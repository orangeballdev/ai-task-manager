/** Database side of src/lib/run-history.ts: reads a task's runs from its activity log. */
import { RUN_START_WHERE, splitRuns, type RunLog, type RunSummary } from "./run-history";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type PrismaLike = any;

/** How many runs back loadRunHistory() looks for results. */
export const MAX_RUNS_LOADED = 20;

/**
 * The task's runs, oldest first. Reads only the run-start lines, the user messages and each
 * run's last agent message — never the whole log, which can be thousands of lines.
 */
export async function loadRunHistory(prisma: PrismaLike, taskId: string): Promise<RunSummary[]> {
  const select = { level: true, content: true, createdAt: true };
  const [starts, users]: [RunLog[], RunLog[]] = await Promise.all([
    prisma.taskLog.findMany({ where: { taskId, ...RUN_START_WHERE }, orderBy: { createdAt: "asc" }, select }),
    prisma.taskLog.findMany({ where: { taskId, level: "user" }, orderBy: { createdAt: "asc" }, select }),
  ]);
  const recent = starts.slice(-MAX_RUNS_LOADED);
  const lastMessages: (RunLog | null)[] = await Promise.all(
    recent.map((start, i) =>
      prisma.taskLog.findFirst({
        where: {
          taskId,
          level: "info",
          createdAt: { gte: start.createdAt, ...(recent[i + 1] ? { lt: recent[i + 1].createdAt } : {}) },
        },
        orderBy: { createdAt: "desc" },
        select,
      }),
    ),
  );
  const from = recent[0]?.createdAt;
  const keep = (l: RunLog) => !from || l.createdAt >= from;
  const runs = splitRuns([
    ...recent,
    ...lastMessages.filter((l): l is RunLog => !!l),
    ...users.filter(keep),
  ]);
  // Number runs by their place in the whole history, not just the loaded window.
  const offset = starts.length - recent.length;
  return runs.map((r) => ({ ...r, number: r.number + offset, trigger: r.number === 1 && offset > 0 && r.trigger === "start" ? "resume" : r.trigger }));
}

/** When the latest run started, or null if the task never ran. */
export async function latestRunStart(prisma: PrismaLike, taskId: string): Promise<Date | null> {
  const log = await prisma.taskLog.findFirst({
    where: { taskId, ...RUN_START_WHERE },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true },
  });
  return log ? new Date(log.createdAt) : null;
}
