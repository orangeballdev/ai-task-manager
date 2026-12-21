// MCP tools for the Inbox — everything waiting for a human (src/lib/inbox.ts). Same service
// layer (src/lib/inbox-store.ts) as the Inbox page and /api/v1/inbox.
import { McpToolError, type McpToolDefinition } from "./protocol";
import { INBOX_DECISIONS, INBOX_TYPES } from "@/lib/inbox";
import { decideInboxItem, listInbox, type InboxResult } from "@/lib/inbox-store";
import { agentRunRulesRefusal } from "@/lib/agents";
import { agentRunCaller } from "@/lib/agents-store";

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
    "Decide one with decide_inbox_item.",
  inputSchema: {
    type: "object",
    properties: {
      type: { type: "string", enum: [...INBOX_TYPES], description: "Only this kind of item." },
      agent: { type: "string", description: "Only this agent's items (agent id), or \"tasks\" for items no agent owns." },
      limit: { type: "number", minimum: 1, maximum: 500, description: "At most this many (default 200)." },
    },
    additionalProperties: false,
  },
  async handler(args) {
    return unwrap(await listInbox(args as Record<string, unknown>));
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
    "requests and replies. Check the item with list_inbox first and confirm with the user before deciding.",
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
    // An agent's run can't approve its own memory notes, proposals or approval requests (src/lib/mcp/run-tokens.ts).
    const callerTaskId = ((ctx ?? {}) as Ctx).callerTaskId;
    const refusal = callerTaskId ? agentRunRulesRefusal(await agentRunCaller(callerTaskId), "decide_inbox_item") : null;
    if (refusal) throw new McpToolError(refusal);
    const c = (ctx ?? {}) as Ctx;
    return { ok: true, ...unwrap(await decideInboxItem(args as Record<string, unknown>, { userId: c.createdByUserId ?? null, via: c.via ?? (c.tokenName ? `MCP · ${c.tokenName}` : "MCP") })) };
  },
};

export const INBOX_TOOLS: Tool[] = [listInboxTool, decideInboxItemTool];
