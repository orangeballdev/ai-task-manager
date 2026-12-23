// MCP tools for the Inbox — everything waiting for a human, and agents' updates (src/lib/inbox.ts). Same service
// layer (src/lib/inbox-store.ts) as the Inbox page and /api/v1/inbox.
import { McpToolError, type McpToolDefinition } from "./protocol";
import { INBOX_DECISIONS, INBOX_TYPES, parseInboxId } from "@/lib/inbox";
import { decideInboxItem, getInboxItem, inboxItemSubject, listInbox, type InboxResult } from "@/lib/inbox-store";
import { WORKLOAD_PLUGINS } from "@/plugins/registry";
import { agentRunRulesRefusal } from "@/lib/agents";
import { agentRunCaller } from "@/lib/agents-store";
import { assertNotSelfApproval } from "./self-approval";

type Ctx = { createdByUserId?: string | null; tokenName?: string; via?: string; callerTaskId?: string | null };
type Tool = McpToolDefinition<unknown>;

/** The Inbox's viewer for this caller: the token's account (their chat actions and read flags). */
function viewerOf(ctx: unknown): { userId: string | null } {
  return { userId: ((ctx ?? {}) as Ctx).createdByUserId ?? null };
}

function unwrap<T>(result: InboxResult<T>): T {
  if (!result.ok) throw new McpToolError(`${result.message}${result.code === "not_found" ? " Use list_inbox to see the open items." : ""}`);
  return result.value;
}

const listInboxTool: Tool = {
  name: "list_inbox",
  title: "List the Inbox (what's waiting for you, and agents' updates)",
  access: "read",
  annotations: { readOnlyHint: true },
  description:
    "Everything waiting for a human, urgent items first, then newest first, then what agents report: team stage approvals and tool requests (tasks awaiting_approval), " +
    "runs that flagged their result for you (kind run_flag, type flagged: the reason as the title, level \"attention\" or \"urgent\", " +
    "the run's result and its task — open until you mark it dealt with, even when the run changed no code), " +
    "agents' self-review suggestions (kind agent_suggestion: an edit to the " +
    "agent's own instructions or learned notes, with the diff, the evidence and a warning when it loosens a restriction), and your assistant-chat actions waiting " +
    "for Approve / Reject (kind chat_action: summary title and lines, destructive, the conversation it came from), and agents' " +
    "updates (kind agent_update, type update: the summary is the one or two sentences an agent sent after a cycle with something to " +
    "report, or that a cycle failed or its budget ran out; only the latest per agent, href opens the full cycle). An update needs no decision: " +
    "actions.primary is null and actions.secondary dismisses it. Each item " +
    "has an id (\"<kind>:<task, proposal or action id>\"), kind, type, the source agent and task, workload and repos, a " +
    "summary, the full body, createdAt, read (whether you've opened it since it last changed), result (for items about a task: " +
    "its latest run's last agent message, else its changes / PR summary, as markdown — a preview of at most 1,500 characters " +
    "with truncated: true when clipped, null when the task has no result yet) and its actions: primary " +
    "(decision \"approve\"), secondary (\"reject\") and reply, each with its label and whether feedback is required. " +
    "Filter by type, agent, task, workload, repo (alias) and unread. needsYou (the open items that need a decision, so without updates), unread, counts and sources cover every open " +
    "item whatever the filters; workloads and repos list the filter options with counts. Read one in full with " +
    "get_inbox_item; decide one with decide_inbox_item. " +
    "Finished tasks waiting in In Review aren't part of the Inbox: type \"review\" lists them. Neither is what waits on an agent's " +
    "own page: the tasks it proposes or plans (list_task_proposals) and the notes it wants to remember (get_agent_memory). " +
    "list_agents' waiting counts them; get_inbox_item and decide_inbox_item take their ids too (\"proposal:<id>\", \"memory_note:<id>\"). " +
    "type \"proposal\" only finds old proposals that belong to no agent.",
  inputSchema: {
    type: "object",
    properties: {
      type: { type: "string", enum: [...INBOX_TYPES], description: "Only this kind of item." },
      agent: { type: "string", description: "Only this agent's items (agent id), or \"tasks\" for items no agent owns." },
      task: { type: "string", description: "Only items about this task (task id)." },
      workload: { type: "string", enum: WORKLOAD_PLUGINS.map((w) => w.id), description: "Only items of this workload (from their task, or what a chat action touches)." },
      repo: { type: "string", description: "Only items about this repository (alias, e.g. \"api\"); items with no repo are left out." },
      unread: { type: "boolean", description: "true: only items you haven't opened since they last changed." },
      status: { type: "string", enum: ["open"], description: "Only \"open\" is supported — decided items leave the Inbox." },
      limit: { type: "number", minimum: 1, maximum: 500, description: "At most this many (default 200)." },
    },
    additionalProperties: false,
  },
  async handler(args, ctx) {
    return unwrap(await listInbox(args as Record<string, unknown>, undefined, viewerOf(ctx)));
  },
};

const getInboxItemTool: Tool = {
  name: "get_inbox_item",
  title: "Get one Inbox item in full",
  access: "read",
  annotations: { readOnlyHint: true },
  description:
    "One open item from list_inbox (or an agent's proposal or memory note, by its id) in full: the complete body (a stage's output, a long draft reply, a proposal's instructions), " +
    "its preview (stage progress, requested packages, PR links), the source agent and task (with its repo/workload context and " +
    "status), its task's result in full (result: the latest run's last agent message, else the changes / PR summary; null = none " +
    "yet), createdAt, read, and its actions with their labels. feedback says, per decision (approve / reject / reply), whether " +
    "feedback is \"required\", \"optional\" or \"none\" (null = not available for this item); feedbackRequired is true when any " +
    "decision requires it. An agent's update (agent_update) only takes reject, which dismisses it; list_agent_cycles has the cycle's full summary. Read-only — it doesn't mark the item read; decide it with decide_inbox_item.",
  inputSchema: {
    type: "object",
    properties: { id: { type: "string", description: "Inbox item id from list_inbox, e.g. \"review:<taskId>\"; \"proposal:<id>\" (list_task_proposals) and \"memory_note:<id>\" (get_agent_memory) work too." } },
    required: ["id"],
    additionalProperties: false,
  },
  async handler(args, ctx) {
    return unwrap(await getInboxItem((args as { id?: unknown }).id, undefined, viewerOf(ctx)));
  },
};

const decideInboxItemTool: Tool = {
  name: "decide_inbox_item",
  title: "Decide an Inbox item",
  access: "write",
  annotations: { destructiveHint: false, idempotentHint: false },
  description:
    "Carries out one decision on an item from list_inbox, exactly like its buttons in the app. \"approve\" is its primary " +
    "action (approve a team stage, approve/retry a tool request, mark a review done, accept a proposal, keep a memory note, mark a flagged run dealt " +
    "with); \"reject\" the secondary one (dismiss a flagged run, dismiss an agent's update — its only decision: an update has nothing to approve or reply to —, revise a stage, decline a tool request, request changes, dismiss a proposal, discard a memory note, reject an agent's self-review " +
    "suggestion — feedback is the reason; to approve one with edited text use decide_agent_suggestion —, reject a chat action); a chat " +
    "action is approved or rejected exactly like its card in the chat — it runs and its result is posted back into that " +
    "conversation (you can't decide one from a task run or from inside the assistant chat itself); \"reply\" sends feedback " +
    "to the task's agent as a message — on a proposal it asks for changes: the proposal leaves the agent's Approvals tab, is rewritten with your " +
    "feedback within a minute or so and comes back to be decided (no task is created). feedback is notes, a reason or the reply text — required for revisions, change " +
    "requests and replies (get_inbox_item says which). Check the item with get_inbox_item first and confirm with the user " +
    "before deciding. Refused from a task run's own MCP session (per-run token) when that run is the task the item is about, " +
    "part of it, or owned by / a cycle of the agent that produced it — an agent never approves its own requests — and from " +
    "every agent run. Self-review suggestions (agent_suggestion), flagged runs (run_flag), agents' updates (agent_update) and chat actions are refused from every task run.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Inbox item id from list_inbox, e.g. \"review:<taskId>\"; \"proposal:<id>\" (list_task_proposals) and \"memory_note:<id>\" (get_agent_memory) work too." },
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
    // A chat action is the user's own confirmation of what the assistant prepared: never from a
    // task run, and never from inside the assistant chat (it would approve its own proposal).
    if (parseInboxId((args as { id?: unknown }).id)?.kind === "chat_action") {
      if (callerTaskId) throw new McpToolError("Chat actions are approved by the user only — a task run can't approve or reject one.");
      if (c.via === "the assistant") throw new McpToolError("The assistant can't approve its own prepared actions — the user approves or rejects them on the card in the chat (or in the Inbox).");
    }
    // A flagged run is there for the user to see: no run may close one for them.
    if (parseInboxId((args as { id?: unknown }).id)?.kind === "run_flag" && callerTaskId) {
      throw new McpToolError("decide_inbox_item refused: a flagged run is dealt with by the user only — a task run can't close one.");
    }
    if (parseInboxId((args as { id?: unknown }).id)?.kind === "agent_update" && callerTaskId) {
      throw new McpToolError("decide_inbox_item refused: an agent's update is there for the user to read — a task run can't dismiss one.");
    }
    // An agent's self-review suggestion changes how an agent behaves: the user's call only.
    if (parseInboxId((args as { id?: unknown }).id)?.kind === "agent_suggestion" && callerTaskId) {
      throw new McpToolError("decide_inbox_item refused: self-review suggestions are approved or rejected by the user only — a task run can't decide one.");
    }
    return { ok: true, ...unwrap(await decideInboxItem(args as Record<string, unknown>, { userId: c.createdByUserId ?? null, via: c.via ?? (c.tokenName ? `MCP · ${c.tokenName}` : "MCP") })) };
  },
};

export const INBOX_TOOLS: Tool[] = [listInboxTool, getInboxItemTool, decideInboxItemTool];
