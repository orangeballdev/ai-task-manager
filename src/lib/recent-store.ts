// Recent tasks and their pins: the service layer behind the sidebar's Recent list and Home's
// Recent grid (src/lib/home-recent-store.ts adds the grid's rich previews), the MCP tools
// list_recent / pin_item / unpin_item (src/lib/mcp/recent-tools.ts), GET /api/v1/recent and
// POST/DELETE /api/v1/recent/{taskId}/pin, and the app's own /api/recent/* routes.
//
// Pins are per user (RecentPin.userKey = the user's id, or "local" while sign-in is off and for
// MCP tokens / API keys with no account — userPreferenceKey()). Pure rules: src/lib/home-recent.ts.
import { prisma } from "./db";
import { userPreferenceKey } from "./user-preferences";
import { MAX_PIN_IMPORT, mergeRecent, parseRecentArgs, pickRecentPreview, type RecentFile, type RecentPreview } from "./home-recent";
import { recentRowContext, recentRowStatus, type StatusTone } from "./shell";

export type RecentResult<T> =
  | { ok: true; value: T }
  | { ok: false; status: 400 | 404; code: "invalid_request" | "not_found"; message: string };

const fail = (status: 400 | 404, code: "invalid_request" | "not_found", message: string): RecentResult<never> => ({ ok: false, status, code, message });

/** The task columns Recent needs (status word, context, previews). */
export const RECENT_TASK_SELECT = {
  id: true, title: true, workload: true, status: true, reviewStatus: true, prUrl: true, prUrls: true, prNumber: true,
  targetBranch: true, scheduledFor: true, isEnabled: true, fileReviews: true, updatedAt: true,
  repos: { select: { alias: true, branch: true } },
} as const;

export interface RecentTaskRow {
  id: string; title: string; workload: string | null; status: string; reviewStatus: string | null; prUrl: string | null; prUrls: string | null;
  prNumber: number | null; targetBranch: string | null; scheduledFor: Date | null; isEnabled: boolean; fileReviews: string | null; updatedAt: Date;
  repos: { alias: string; branch: string | null }[];
}

/** One entry of list_recent / GET /api/v1/recent. */
export interface RecentItem {
  taskId: string;
  title: string;
  workload: string;
  /** The raw TaskStatus. */
  status: string;
  /** The coloured status word the app shows ("Running", "Needs you", "In review", …). */
  statusLabel: string;
  tone: StatusTone;
  /** The blue dot: awaiting_approval, or In Review with no decision yet. */
  needsYou: boolean;
  /** "<repo alias>" (or "<alias> +N"), else the workload — the second line of a sidebar row. */
  context: string;
  contextIsRepo: boolean;
  pinned: boolean;
  pinnedAt: string | null;
  updatedAt: string;
  /** Which preview the Home card shows: html, image, video, markdown, pr or placeholder. */
  previewType: RecentPreview["kind"];
}

export interface RecentRows {
  rows: RecentTaskRow[];
  /** taskId → when it was pinned. */
  pins: Map<string, Date>;
  files: Map<string, RecentFile[]>;
}

/** Pinned tasks first (newest pin first), then the latest of the rest — `limit` in all. */
export async function loadRecentRows(userId: string | null | undefined, opts: { limit: number; pinnedOnly?: boolean }): Promise<RecentRows> {
  const userKey = userPreferenceKey(userId);
  const pinRows = (await prisma.recentPin.findMany({
    where: { userKey, task: { isRecurringTemplate: false } },
    orderBy: { createdAt: "desc" },
    take: opts.limit,
    select: { taskId: true, createdAt: true },
  })) as { taskId: string; createdAt: Date }[];
  const pins = new Map(pinRows.map((p) => [p.taskId, p.createdAt]));

  const [pinnedTasks, latest] = await Promise.all([
    pinRows.length
      ? (prisma.task.findMany({ where: { id: { in: pinRows.map((p) => p.taskId) } }, select: RECENT_TASK_SELECT }) as Promise<RecentTaskRow[]>)
      : Promise.resolve([] as RecentTaskRow[]),
    opts.pinnedOnly
      ? Promise.resolve([] as RecentTaskRow[])
      : (prisma.task.findMany({
          where: { isRecurringTemplate: false, ...(pinRows.length ? { id: { notIn: pinRows.map((p) => p.taskId) } } : {}) },
          select: RECENT_TASK_SELECT,
          orderBy: { updatedAt: "desc" },
          take: opts.limit,
        }) as Promise<RecentTaskRow[]>),
  ]);
  const byId = new Map(pinnedTasks.map((t) => [t.id, t]));
  const pinnedOrdered = pinRows.map((p) => byId.get(p.taskId)).filter((t): t is RecentTaskRow => Boolean(t));
  const rows = mergeRecent(pinnedOrdered, latest, opts.limit, opts.pinnedOnly);

  const files = new Map<string, RecentFile[]>();
  if (rows.length) {
    const fileRows = (await prisma.file.findMany({
      where: { taskId: { in: rows.map((t) => t.id) }, isFolder: false },
      select: { id: true, name: true, mimeType: true, size: true, taskId: true },
      orderBy: { createdAt: "asc" },
    })) as (RecentFile & { taskId: string })[];
    for (const f of fileRows) files.set(f.taskId, [...(files.get(f.taskId) ?? []), f]);
  }
  return { rows, pins, files };
}

export function toRecentItem(row: RecentTaskRow, pinnedAt: Date | undefined, previewType: RecentPreview["kind"], now = new Date()): RecentItem {
  const s = recentRowStatus(row, now);
  return {
    taskId: row.id,
    title: row.title,
    workload: row.workload || "coding",
    status: row.status,
    statusLabel: s.label,
    tone: s.tone,
    needsYou: s.needsYou,
    context: recentRowContext(row),
    contextIsRepo: row.repos.length > 0,
    pinned: Boolean(pinnedAt),
    pinnedAt: pinnedAt ? pinnedAt.toISOString() : null,
    updatedAt: row.updatedAt.toISOString(),
    previewType,
  };
}

/** list_recent / GET /api/v1/recent. Args: { pinnedOnly?, limit? } (strings accepted). */
export async function listRecent(userId: string | null | undefined, raw: Record<string, unknown> = {}): Promise<RecentResult<{ items: RecentItem[]; pinnedCount: number }>> {
  const args = parseRecentArgs(raw);
  if (!args.ok) return fail(400, "invalid_request", args.message);
  const { rows, pins, files } = await loadRecentRows(userId, args.value);
  const now = new Date();
  const items = rows.map((r) => toRecentItem(r, pins.get(r.id), pickRecentPreview(r, files.get(r.id) ?? []).kind, now));
  const pinnedCount = await prisma.recentPin.count({ where: { userKey: userPreferenceKey(userId), task: { isRecurringTemplate: false } } });
  return { ok: true, value: { items, pinnedCount } };
}

async function findPinnableTask(taskId: unknown): Promise<RecentResult<{ id: string; title: string }>> {
  if (typeof taskId !== "string" || !taskId.trim()) return fail(400, "invalid_request", "taskId is required.");
  const task = (await prisma.task.findUnique({ where: { id: taskId.trim() }, select: { id: true, title: true, isRecurringTemplate: true } })) as
    | { id: string; title: string; isRecurringTemplate: boolean }
    | null;
  if (!task) return fail(404, "not_found", `Task ${taskId} not found.`);
  if (task.isRecurringTemplate) return fail(400, "invalid_request", "Recurring templates don't appear in Recent and can't be pinned.");
  return { ok: true, value: { id: task.id, title: task.title } };
}

export interface PinState {
  taskId: string;
  title: string;
  pinned: boolean;
  pinnedAt: string | null;
}

/** Pin a task to the top of Recent. Idempotent: pinning a pinned task keeps its original time. */
export async function pinRecentTask(userId: string | null | undefined, taskId: unknown): Promise<RecentResult<PinState>> {
  const found = await findPinnableTask(taskId);
  if (!found.ok) return found;
  const userKey = userPreferenceKey(userId);
  const pin = (await prisma.recentPin.upsert({
    where: { userKey_taskId: { userKey, taskId: found.value.id } },
    create: { userKey, taskId: found.value.id },
    update: {},
    select: { createdAt: true },
  })) as { createdAt: Date };
  return { ok: true, value: { taskId: found.value.id, title: found.value.title, pinned: true, pinnedAt: pin.createdAt.toISOString() } };
}

/** Unpin a task. Idempotent: unpinning a task that isn't pinned succeeds. */
export async function unpinRecentTask(userId: string | null | undefined, taskId: unknown): Promise<RecentResult<PinState>> {
  if (typeof taskId !== "string" || !taskId.trim()) return fail(400, "invalid_request", "taskId is required.");
  const id = taskId.trim();
  const task = (await prisma.task.findUnique({ where: { id }, select: { id: true, title: true } })) as { id: string; title: string } | null;
  if (!task) return fail(404, "not_found", `Task ${id} not found.`);
  await prisma.recentPin.deleteMany({ where: { userKey: userPreferenceKey(userId), taskId: id } });
  return { ok: true, value: { taskId: id, title: task.title, pinned: false, pinnedAt: null } };
}

/**
 * The one-time move of a browser's localStorage pins (newest first) to the server. Unknown
 * tasks and recurring templates are skipped; already-pinned tasks keep their time. Imported
 * pins go below the ones already on the server, in the browser's order (each gets a createdAt
 * one second older than the one before it).
 */
export async function importRecentPins(userId: string | null | undefined, taskIds: unknown): Promise<RecentResult<{ imported: string[] }>> {
  if (!Array.isArray(taskIds)) return fail(400, "invalid_request", "taskIds must be an array of task ids.");
  const ids = [...new Set(taskIds.filter((x): x is string => typeof x === "string" && x.trim() !== "").map((x) => x.trim()))].slice(0, MAX_PIN_IMPORT);
  if (ids.length === 0) return { ok: true, value: { imported: [] } };
  const userKey = userPreferenceKey(userId);
  const [tasks, existing, oldest] = await Promise.all([
    prisma.task.findMany({ where: { id: { in: ids }, isRecurringTemplate: false }, select: { id: true } }) as Promise<{ id: string }[]>,
    prisma.recentPin.findMany({ where: { userKey, taskId: { in: ids } }, select: { taskId: true } }) as Promise<{ taskId: string }[]>,
    prisma.recentPin.findFirst({ where: { userKey }, orderBy: { createdAt: "asc" }, select: { createdAt: true } }) as Promise<{ createdAt: Date } | null>,
  ]);
  const valid = new Set(tasks.map((t) => t.id));
  const already = new Set(existing.map((p) => p.taskId));
  const todo = ids.filter((id) => valid.has(id) && !already.has(id));
  const base = (oldest?.createdAt ?? new Date()).getTime() - 1000;
  for (const [i, taskId] of todo.entries()) {
    await prisma.recentPin.create({ data: { userKey, taskId, createdAt: new Date(base - i * 1000) } });
  }
  return { ok: true, value: { imported: todo } };
}
