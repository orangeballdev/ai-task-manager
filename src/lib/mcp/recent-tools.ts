// MCP tools for Recent — what the sidebar's Recent list and Home's Recent grid show — and its
// pins. Same service layer (src/lib/recent-store.ts) as the Home page, GET /api/v1/recent and
// POST/DELETE /api/v1/recent/{taskId}/pin. Pins are per user: the in-app assistant runs these
// as the signed-in user; MCP tokens have no account, so they use the shared "local" pins.
import { McpToolError, type McpToolDefinition } from "./protocol";
import { RECENT_DEFAULT_LIMIT, RECENT_MAX_LIMIT } from "@/lib/home-recent";
import { listRecent, pinRecentTask, unpinRecentTask, type RecentResult } from "@/lib/recent-store";

type Ctx = { createdByUserId?: string | null };
type Tool = McpToolDefinition<unknown>;

const userOf = (ctx: unknown): string | null => ((ctx ?? {}) as Ctx).createdByUserId ?? null;

function unwrap<T>(result: RecentResult<T>): T {
  if (!result.ok) throw new McpToolError(`${result.message}${result.code === "not_found" ? " Use list_recent or list_tasks to find the task id." : ""}`);
  return result.value;
}

const TASK_ID = { taskId: { type: "string", description: "The task's id (from list_recent or list_tasks)." } };

const listRecentTool: Tool = {
  name: "list_recent",
  title: "List recent tasks (sidebar Recent and Home grid)",
  access: "read",
  annotations: { readOnlyHint: true },
  description:
    "What the app's Recent list and Home's Recent grid show: pinned tasks first (newest pin first), then the most recently " +
    "updated tasks. Each item has taskId, title, workload, status (raw) and statusLabel (the coloured word the app shows: " +
    "Running, Needs you, In review, Failed, Queued, Scheduled …) with its tone, needsYou (the blue dot: awaiting a decision, " +
    "or finished In Review with no review yet), context (the repo alias, or the workload when there's no repo) and " +
    "contextIsRepo, pinned and pinnedAt, updatedAt, and previewType (html, image, video, markdown, pr or placeholder — the " +
    "card's preview). pinnedCount is the total number of pins. Pin or unpin with pin_item / unpin_item.",
  inputSchema: {
    type: "object",
    properties: {
      pinnedOnly: { type: "boolean", description: "Only pinned tasks." },
      limit: { type: "number", minimum: 1, maximum: RECENT_MAX_LIMIT, description: `At most this many (default ${RECENT_DEFAULT_LIMIT}, the Home grid's size).` },
    },
    additionalProperties: false,
  },
  async handler(args, ctx) {
    return unwrap(await listRecent(userOf(ctx), (args ?? {}) as Record<string, unknown>));
  },
};

const pinItemTool: Tool = {
  name: "pin_item",
  title: "Pin a task to the top of Recent",
  access: "write",
  annotations: { destructiveHint: false, idempotentHint: true },
  description:
    "Pins a task so it stays at the top of Home's Recent grid (and list_recent), on every device. Pinning a task that is " +
    "already pinned changes nothing. Recurring templates can't be pinned. Returns { taskId, title, pinned, pinnedAt }.",
  inputSchema: { type: "object", properties: TASK_ID, required: ["taskId"], additionalProperties: false },
  async handler(args, ctx) {
    return unwrap(await pinRecentTask(userOf(ctx), (args as { taskId?: unknown }).taskId));
  },
};

const unpinItemTool: Tool = {
  name: "unpin_item",
  title: "Unpin a task from Recent",
  access: "write",
  annotations: { destructiveHint: false, idempotentHint: true },
  description:
    "Removes a task's pin so it goes back to its place by last update in Recent. Unpinning a task that isn't pinned " +
    "changes nothing. The task itself is untouched. Returns { taskId, title, pinned: false, pinnedAt: null }.",
  inputSchema: { type: "object", properties: TASK_ID, required: ["taskId"], additionalProperties: false },
  async handler(args, ctx) {
    return unwrap(await unpinRecentTask(userOf(ctx), (args as { taskId?: unknown }).taskId));
  },
};

export const RECENT_TOOLS: Tool[] = [listRecentTool, pinItemTool, unpinItemTool];
