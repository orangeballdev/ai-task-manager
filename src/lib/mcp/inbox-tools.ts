// MCP tools for the Inbox — everything waiting for a human (src/lib/inbox.ts). Same service
// layer (src/lib/inbox-store.ts) as the Inbox page and /api/v1/inbox.
import { McpToolError, type McpToolDefinition } from "./protocol";
import { INBOX_DECISIONS, INBOX_TYPES } from "@/lib/inbox";
import { decideInboxItem, getInboxItem, inboxItemSubject, listInbox, type InboxResult } from "@/lib/inbox-store";
import { agentRunRulesRefusal } from "@/lib/agents";
import { agentRunCaller } from "@/lib/agents-store";
import { assertNotSelfApproval } from "./self-approval";

type Ctx = { createdByUserId?: string | null; tokenName?: string; via?: string; callerTaskId?: string | null };
type Tool = McpToolDefinition<unknown>;

function unwrap<T>(result: InboxResult<T>): T {
  if (!result.ok) throw new McpToolError(`${result.message}${result.code === "not_found" ? " Use list_inbox to see the open items." : ""}`);
  return result.value;
}

const listInboxTool: Tool = {
  name: "list_inbox",
  title: "List the Inbox (everything waiting for you)",
  access: "read",
  annotations: { readOnlyHint: true },
  description:
    "Everything waiting for a human, newest first: team stage approvals and tool requests (tasks awaiting_approval), " +
    "finished tasks In Review with no decision yet, and pending proposals from agents. Each item has an id " +
    "(\"<kind>:<task or proposal id>\"), kind, type, the source agent and task, a summary, the full body (a stage's output, " +
    "a result summary, a proposal's instructions), createdAt and its actions: primary (decision \"approve\"), secondary " +
    "(\"reject\") and reply, each with its label and whether feedback is required. counts and sources cover every open item. " +
    "needsYou is the total number of open items (the Inbox badge); counts has it by type. Read one in full with get_inbox_item; " +
    "decide one with decide_inbox_item.",
  inputSchema: {
    type: "object",
    properties: {
      type: { type: "string", enum: [...INBOX_TYPES], description: "Only this kind of item." },
      agent: { type: "string", description: "Only this agent's items (agent id), or \"tasks\" for items no agent owns." },
      task: { type: "string", description: "Only items about this task (task id)." },
      status: { type: "string", enum: ["open"], description: "Only \"open\" is supported — decided items leave the Inbox." },
      limit: { type: "number", minimum: 1, maximum: 500, description: "At most this many (default 200)." },
    },
    additionalProperties: false,
  },
  async handler(args) {
    return unwrap(await listInbox(args as Record<string, unknown>));
  },
};

const getInboxItemTool: Tool = {
  name: "get_inbox_item",
  title: "Get one Inbox item in full",
  access: "read",
  annotations: { readOnlyHint: true },
  description:
    "One open item from list_inbox in full: the complete body (a stage's output, a long draft reply, a proposal's instructions), " +
    "its preview (stage progress, requested packages, PR links), the source agent and task (with its repo/workload context and " +
    "status), createdAt, and its actions with their labels. feedback says, per decision (approve / reject / reply), whether " +
    "feedback is \"required\", \"optional\" or \"none\" (null = not available for this item); feedbackRequired is true when any " +
    "decision requires it. Read-only — decide it with decide_inbox_item.",
  inputSchema: {
    type: "object",
    properties: { id: { type: "string", description: "Inbox item id from list_inbox, e.g. \"review:<taskId>\"." } },
    required: ["id"],
    additionalProperties: false,
  },
  async handler(args) {
    return unwrap(await getInboxItem((args as { id?: unknown }).id));
  },
};

const decideInboxItemTool: Tool = {
  name: "decide_inbox_item",
  title: "Decide an Inbox item",
  access: "write",
  annotations: { destructiveHint: false, idempotentHint: false },
  description:
    "Carries out one decision on an item from list_inbox, exactly like its buttons in the app. \"approve\" is its primary " +
    "action (approve a team stage, approve/retry a tool request, mark a review done, accept a proposal); \"reject\" the " +
    "secondary one (revise a stage, decline a tool request, request changes, dismiss a proposal); \"reply\" sends feedback " +
    "to the task's agent as a message. feedback is notes, a reason or the reply text — required for revisions, change " +
    "requests and replies (get_inbox_item says which). Check the item with get_inbox_item first and confirm with the user " +
    "before deciding. Refused from a task run's own MCP session (per-run token) when that run is the task the item is about, " +
    "part of it, or owned by / a cycle of the agent that produced it — an agent never approves its own requests.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Inbox item id from list_inbox, e.g. \"review:<taskId>\"." },
      decision: { type: "string", enum: [...INBOX_DECISIONS] },
      feedback: { type: "string", description: "Notes, a reason, or the reply text." },
    },
    required: ["id", "decision"],
    additionalProperties: false,
  },
  async handler(args, ctx) {
    // A task run can't decide its own item (src/lib/mcp/self-approval.ts) …
    await assertNotSelfApproval(ctx, () => inboxItemSubject((args as { id?: unknown }).id), "decide_inbox_item");
    // … and an agent's run can't decide any Inbox item (src/lib/mcp/run-tokens.ts).
    const callerTaskId = ((ctx ?? {}) as Ctx).callerTaskId;
    const refusal = callerTaskId ? agentRunRulesRefusal(await agentRunCaller(callerTaskId), "decide_inbox_item") : null;
    if (refusal) throw new McpToolError(refusal);
    const c = (ctx ?? {}) as Ctx;
    return { ok: true, ...unwrap(await decideInboxItem(args as Record<string, unknown>, { userId: c.createdByUserId ?? null, via: c.via ?? (c.tokenName ? `MCP · ${c.tokenName}` : "MCP") })) };
  },
};

export const INBOX_TOOLS: Tool[] = [listInboxTool, getInboxItemTool, decideInboxItemTool];
