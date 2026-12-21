// The DB half of the Calm Duet app shell: what the icon rail, the sidebar (Inbox badge,
// Recent tasks, this month's spend) and the /inbox page show. Rendered once by the root
// layout and then refreshed by the sidebar through GET /api/shell. Pure rules in
// src/lib/shell.ts.
import { prisma } from "./db";
import { getEnabledPlugins } from "./workload-settings";
import { enabledWorkloads } from "../plugins/registry";
import { getSavedRepos } from "./repos";
import { loadShellAgents } from "./agents-store";
import { needsUser, recentRowContext, recentRowStatus, type ShellData, type ShellTask } from "./shell";

export type { ShellAgent, ShellData, ShellTask, ShellWorkload } from "./shell";

/** How many tasks the sidebar's Recent section lists. */
export const RECENT_LIMIT = 7;

const SHELL_TASK_SELECT = {
  id: true,
  title: true,
  workload: true,
  status: true,
  reviewStatus: true,
  prUrl: true,
  prUrls: true,
  scheduledFor: true,
  isEnabled: true,
  fileReviews: true,
  updatedAt: true,
  repos: { select: { alias: true } },
} as const;

type ShellTaskRow = {
  id: string;
  title: string;
  workload: string | null;
  status: string;
  reviewStatus: string | null;
  prUrl: string | null;
  prUrls: string | null;
  scheduledFor: Date | null;
  isEnabled: boolean;
  fileReviews: string | null;
  updatedAt: Date;
  repos: { alias: string }[];
};

export function toShellTask(row: ShellTaskRow, now = new Date()): ShellTask {
  const s = recentRowStatus(row, now);
  return {
    id: row.id,
    title: row.title,
    workload: row.workload || "coding",
    status: row.status,
    statusLabel: s.label,
    tone: s.tone,
    needsYou: s.needsYou,
    context: recentRowContext(row),
    contextIsRepo: row.repos.length > 0,
    updatedAt: row.updatedAt.toISOString(),
  };
}

function startOfMonth(now = new Date()): Date {
  return new Date(now.getFullYear(), now.getMonth(), 1);
}

/** Every task that needs the user, newest first (the Inbox list). */
export async function loadNeedsYouTasks(): Promise<ShellTask[]> {
  const rows = (await prisma.task.findMany({
    where: {
      isRecurringTemplate: false,
      OR: [
        { status: "awaiting_approval" },
        // `not: "done"` alone would drop NULL rows (SQL NULL semantics), so NULL is listed explicitly.
        { status: { in: ["completed", "no_changes"] }, OR: [{ reviewStatus: null }, { reviewStatus: { not: "done" } }] },
      ],
    },
    select: SHELL_TASK_SELECT,
    orderBy: { updatedAt: "desc" },
    take: 500,
  })) as ShellTaskRow[];
  const now = new Date();
  return rows.filter((r) => needsUser(r)).map((r) => toShellTask(r, now));
}

async function monthSpend(): Promise<number> {
  const since = startOfMonth();
  const [tasks, usage] = await Promise.all([
    prisma.task.aggregate({ _sum: { estimatedCost: true }, where: { isRecurringTemplate: false, createdAt: { gte: since } } }),
    prisma.llmGatewayUsage.aggregate({ _sum: { estimatedCost: true }, where: { createdAt: { gte: since } } }),
  ]);
  return (tasks._sum.estimatedCost ?? 0) + (usage._sum.estimatedCost ?? 0);
}

export async function loadShellData(): Promise<ShellData> {
  const [recentRows, needsYou, taskCount, spend, enabled, agents] = await Promise.all([
    prisma.task.findMany({
      where: { isRecurringTemplate: false },
      select: SHELL_TASK_SELECT,
      orderBy: { updatedAt: "desc" },
      take: RECENT_LIMIT,
    }) as Promise<ShellTaskRow[]>,
    loadNeedsYouTasks(),
    prisma.task.count({ where: { isRecurringTemplate: false } }),
    monthSpend().catch(() => 0),
    getEnabledPlugins(prisma),
    loadShellAgents(),
  ]);
  const now = new Date();
  return {
    recent: recentRows.map((r) => toShellTask(r, now)),
    needsYouCount: needsYou.length,
    taskCount,
    monthSpend: spend,
    workloads: enabledWorkloads(enabled).map((p) => ({ id: p.id, label: p.label, icon: p.icon })),
    agents,
  };
}

/** Saved repositories for the home hero's repo chip: alias + URL. */
export async function loadRepoChoices(): Promise<{ alias: string; url: string }[]> {
  const repos = await getSavedRepos();
  return repos.map((r) => ({ alias: r.alias, url: r.url }));
}
