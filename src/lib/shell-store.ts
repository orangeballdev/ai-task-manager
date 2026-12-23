// The DB half of the Calm Duet app shell: what the icon rail (Inbox, Assistant
// and Agents badges, workloads) and the command palette (recent tasks) show. The Inbox's items come from src/lib/inbox-store.ts. Rendered once by the root
// layout and then refreshed by the shell through GET /api/shell. Pure rules in
// src/lib/shell.ts.
import { prisma } from "./db";
import { getEnabledPlugins } from "./workload-settings";
import { enabledWorkloads } from "../plugins/registry";
import { loadShellAgents } from "./agents-store";
import { loadInboxItems } from "./inbox-store";
import { loadChatApprovals, loadRunningChats } from "./assistant-store";
import { NO_CHAT_APPROVALS } from "./assistant-approvals";
import { isInInbox, needsDecision, unreadCount } from "./inbox";
import { recentRowContext, recentRowStatus, type ShellData, type ShellTask } from "./shell";

export type { ShellAgent, ShellData, ShellTask, ShellWorkload } from "./shell";

/** How many recent tasks the command palette lists. */
export const RECENT_LIMIT = 5;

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
  flagLevel: true,
  toolRequest: true,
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
  flagLevel: string | null;
  toolRequest: string | null;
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

/**
 * `userId` is the signed-in account (null while sign-in is off): pending chat approvals are
 * per conversation owner, so they count only for the caller.
 */
export async function loadShellData(userId: string | null = null): Promise<ShellData> {
  // Everything open for the caller, with their read flags: shared items, their chat actions, and
  // what waits on the agents' own pages, which counts for the Agents badge but not the Inbox's.
  const open = await loadInboxItems(prisma, { userId }, { agentItems: true }).catch(() => []);
  const inbox = open.filter(isInInbox);
  const [recentRows, taskCount, enabled, agents, chatApprovals, chatRunning] = await Promise.all([
    prisma.task.findMany({
      where: { isRecurringTemplate: false },
      select: SHELL_TASK_SELECT,
      orderBy: { updatedAt: "desc" },
      take: RECENT_LIMIT,
    }) as Promise<ShellTaskRow[]>,
    prisma.task.count({ where: { isRecurringTemplate: false } }),
    getEnabledPlugins(prisma),
    loadShellAgents(new Date(), undefined, open),
    loadChatApprovals(userId).catch(() => NO_CHAT_APPROVALS),
    loadRunningChats(userId).catch(() => []),
  ]);
  const now = new Date();
  return {
    recent: recentRows.map((r) => toShellTask(r, now)),
    needsYouCount: inbox.filter(needsDecision).length,
    inboxUnread: unreadCount(inbox),
    chatApprovals,
    chatRunning,
    taskCount,
    workloads: enabledWorkloads(enabled).map((p) => ({ id: p.id, label: p.label, icon: p.icon })),
    agents,
  };
}
