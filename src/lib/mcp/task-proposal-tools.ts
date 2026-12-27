// MCP tools for suggested tasks — to-do tasks proposed by agents' cycles
// (src/lib/task-suggestions.ts). Same service layer
// (src/lib/task-suggestions-store.ts) as the agent page's
// Approvals tab and /api/v1/task-proposals.
import { CONNECTORS_ENABLED } from "@/lib/connectors/registry";
import { McpToolError, type McpToolDefinition } from "./protocol";
import { agentRunRulesRefusal } from "@/lib/agents";
import { agentRunCaller } from "@/lib/agents-store";
import { PROPOSAL_VIEWS } from "@/lib/task-suggestions";
import {
  acceptProposal,
  bulkProposalAction,
  dismissProposal,
  listProposals,
  type ProposalServiceResult,
} from "@/lib/task-suggestions-store";

type Ctx = { createdByUserId?: string | null; callerTaskId?: string | null };
type Tool = McpToolDefinition<unknown>;

function unwrap<T>(result: ProposalServiceResult<T>): T {
  if (!result.ok) throw new McpToolError(`${result.message}${result.code === "not_found" ? " Use list_task_proposals to see the ids." : ""}`);
  return result.value;
}

const userOf = (ctx: unknown): string | null => ((ctx ?? {}) as Ctx).createdByUserId ?? null;

/** Deciding a proposal is the user's job: an agent's run may not accept its own (or any) work. */
async function assertNotAgentRun(ctx: unknown, tool: string): Promise<void> {
  const taskId = ((ctx ?? {}) as Ctx).callerTaskId;
  const refusal = taskId ? agentRunRulesRefusal(await agentRunCaller(taskId), tool) : null;
  if (refusal) throw new McpToolError(refusal);
}

const listTaskProposalsTool: Tool = {
  name: "list_task_proposals",
  title: "List suggested tasks",
  access: "read",
  annotations: { readOnlyHint: true },
  description:
    "To-do tasks proposed by agents (see list_agents): when an agent's cycle decides work needs the user's go-ahead it " +
    "proposes it instead of creating a task. Each proposal has a title, an agent-ready description, a rationale, a " +
    "size (xs/s/m/l), a category, the repository it's for (may be empty) and agentId. Older proposals may come from " +
    "the per-repository scans that no longer exist (scanId set, agentId null); they can still be accepted or " +
    "dismissed. plannedTask: true marks a task the agent wants to run that needs approval (its requireTaskApproval setting). " +
    "branches says where the task would start and where its work would go if approved now (repos[].startsFrom, " +
    "destination.label, and whether each comes from the agent's setting, the repository or the system default); null once decided or without a repository. " +
    "They wait on the agent's Approvals tab, not in the Inbox (list_inbox leaves them out). Defaults to pending proposals.",
  inputSchema: {
    type: "object",
    properties: {
      status: { type: "string", enum: [...PROPOSAL_VIEWS], description: "Which proposals (default pending)." },
      repoUrl: { type: "string", description: "Only this repository's proposals." },
      agentId: { type: "string", description: "Only this agent's proposals." },
      limit: { type: "number", minimum: 1, maximum: 200, description: "At most this many (default 50)." },
    },
    additionalProperties: false,
  },
  async handler(args) {
    return unwrap(await listProposals(args as Record<string, unknown>));
  },
};

const acceptTaskProposalTool: Tool = {
  name: "accept_task_proposal",
  title: "Accept a suggested task",
  access: "write",
  annotations: { destructiveHint: false, idempotentHint: false },
  description:
    "Turns a proposal into a real task on its repository, with the repo's saved defaults (an agent's proposal becomes " +
    "that agent's task, with its branch settings, " + (CONNECTORS_ENABLED ? "connectors and " : "") + "budgets). The task is queued at once; " +
    "start: false parks it in the backlog instead (To Do, not started). title/description edit it first; to have it rewritten " +
    "and checked by the user before it's accepted, use decide_inbox_item with id \"proposal:<id>\" and decision \"reply\". Pass ids " +
    "(instead of id) to accept several at once. Refused from an agent's own run.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Proposal id (from list_task_proposals)." },
      ids: { type: "array", items: { type: "string" }, description: "Several proposal ids (no edits)." },
      start: { type: "boolean", description: "Queue the task at once (default true); false = leave it in the backlog." },
      title: { type: "string", description: "Edited title (single id only)." },
      description: { type: "string", description: "Edited description, the agent's instructions (single id only)." },
    },
    additionalProperties: false,
  },
  async handler(args, ctx) {
    await assertNotAgentRun(ctx, "accept_task_proposal");
    const { id, ids, ...body } = args as Record<string, unknown>;
    if (ids !== undefined) return unwrap(await bulkProposalAction({ ids, action: "accept", start: body.start }, userOf(ctx)));
    if (id === undefined) throw new McpToolError("Pass id (or ids).");
    return { accepted: true, ...unwrap(await acceptProposal(id, body, userOf(ctx))) };
  },
};

const dismissTaskProposalTool: Tool = {
  name: "dismiss_task_proposal",
  title: "Dismiss a suggested task",
  access: "write",
  annotations: { destructiveHint: false, idempotentHint: true },
  description:
    "Dismisses a proposal, keeping the optional reason with it. Pass ids (instead of id) to dismiss several at once.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Proposal id." },
      ids: { type: "array", items: { type: "string" }, description: "Several proposal ids." },
      reason: { type: "string", description: "Why not (kept with the proposal)." },
    },
    additionalProperties: false,
  },
  async handler(args, ctx) {
    await assertNotAgentRun(ctx, "dismiss_task_proposal");
    const { id, ids, reason } = args as Record<string, unknown>;
    if (ids !== undefined) return unwrap(await bulkProposalAction({ ids, action: "dismiss", reason }));
    if (id === undefined) throw new McpToolError("Pass id (or ids).");
    return { dismissed: true, proposal: unwrap(await dismissProposal(id, { reason })) };
  },
};

export const TASK_PROPOSAL_TOOLS: Tool[] = [listTaskProposalsTool, acceptTaskProposalTool, dismissTaskProposalTool];
