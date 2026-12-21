// The DB half of the Calm Duet app shell: what the icon rail, the sidebar (Inbox badge,
// Recent tasks, this month's spend). The Inbox's items come from src/lib/inbox-store.ts. Rendered once by the root
// layout and then refreshed by the sidebar through GET /api/shell. Pure rules in
// src/lib/shell.ts.
import { prisma } from "./db";
import { getEnabledPlugins } from "./workload-settings";
import { enabledWorkloads } from "../plugins/registry";
import { getSavedRepos } from "./repos";
import { loadShellAgents } from "./agents-store";
import { loadInboxItems } from "./inbox-store";
import { loadChatApprovals, loadRunningChats } from "./assistant-store";
import { NO_CHAT_APPROVALS } from "./assistant-approvals";
import { unreadCount } from "./inbox";
import { recentRowContext, recentRowStatus, type ShellData, type ShellTask } from "./shell";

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

async function monthSpend(): Promise<number> {
  const since = startOfMonth();
  const [tasks, usage] = await Promise.all([
    prisma.task.aggregate({ _sum: { estimatedCost: true }, where: { isRecurringTemplate: false, createdAt: { gte: since } } }),
    prisma.llmGatewayUsage.aggregate({ _sum: { estimatedCost: true }, where: { createdAt: { gte: since } } }),
  ]);
  return (tasks._sum.estimatedCost ?? 0) + (usage._sum.estimatedCost ?? 0);
}

/**
 * `userId` is the signed-in account (null while sign-in is off): pending chat approvals are
 * per conversation owner, so they count only for the caller.
 */
export async function loadShellData(userId: string | null = null): Promise<ShellData> {
  // The caller's Inbox: shared items plus their chat actions, with their read flags.
  const inbox = await loadInboxItems(prisma, { userId }).catch(() => []);
  const [recentRows, taskCount, spend, enabled, agents, chatApprovals, chatRunning] = await Promise.all([
    prisma.task.findMany({
      where: { isRecurringTemplate: false },
      select: SHELL_TASK_SELECT,
      orderBy: { updatedAt: "desc" },
      take: RECENT_LIMIT,
    }) as Promise<ShellTaskRow[]>,
    prisma.task.count({ where: { isRecurringTemplate: false } }),
    monthSpend().catch(() => 0),
    getEnabledPlugins(prisma),
    loadShellAgents(new Date(), undefined, inbox),
    loadChatApprovals(userId).catch(() => NO_CHAT_APPROVALS),
    loadRunningChats(userId).catch(() => []),
  ]);
  const now = new Date();
  return {
    recent: recentRows.map((r) => toShellTask(r, now)),
    needsYouCount: inbox.length,
    inboxUnread: unreadCount(inbox),
    chatApprovals,
    chatRunning,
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
