// MCP tools for approval rules (src/lib/approval-rules.ts) — the rules that make risky actions
// wait for the user — and the log of their decisions. Same service layer
// (src/lib/approval-rules-store.ts, decideApprovalRequest in task-actions.ts) as the Rules &
// Permissions tabs, Settings → Approvals and /api/v1/approval-rules + /api/v1/approval-requests.
import { CONNECTORS_ENABLED } from "@/lib/connectors/registry";
import { McpToolError, type McpToolDefinition } from "./protocol";
import { APPROVAL_ACTIONS, REQUEST_STATUSES, RULE_EFFECTS, RULE_SCOPES } from "@/lib/approval-rules";
import {
  createApprovalRule,
  deleteApprovalRule,
  listApprovalRequests,
  listApprovalRules,
  updateApprovalRule,
  type ApprovalResult,
} from "@/lib/approval-rules-store";
import { decideApprovalRequest } from "@/lib/task-actions";
import { agentRunRulesRefusal } from "@/lib/agents";
import { agentRunCaller } from "@/lib/agents-store";
import { prisma } from "@/lib/db";
import { assertNotSelfApproval } from "./self-approval";

type Ctx = { createdByUserId?: string | null; tokenName?: string; via?: string; callerTaskId?: string | null };

/** Agent runs (per-run MCP token, see src/lib/mcp/run-tokens.ts) may not touch the rules that govern them. */
async function assertNotAgentRun(ctx: unknown, tool: string): Promise<void> {
  const taskId = ((ctx ?? {}) as Ctx).callerTaskId;
  if (!taskId) return;
  const refusal = agentRunRulesRefusal(await agentRunCaller(taskId), tool);
  if (refusal) throw new McpToolError(refusal);
}
type Tool = McpToolDefinition<unknown>;

function unwrap<T>(result: ApprovalResult<T>): T {
  if (!result.ok) throw new McpToolError(result.message);
  return result.value;
}

const ACTIONS_DOC =
  "Actions: push_protected_branch (the worker pushing straight to a branch matching config.branches, default main/master), " +
  "public_post (posting/scheduling/replying publicly, e.g. social media), external_message (email, support replies; Gmail's send " +
  "tool is blocked until approved), cost_over (a task estimated over config.usd dollars before it starts — from its cost budget or " +
  "the median of similar tasks; config.requireWhenUnknown also asks when there's no estimate), use_secret (a run being handed stored " +
  "credentials: " + (CONNECTORS_ENABLED ? "connector:<type>, " : "") + "mcp:<server>, tool:<id>, globs allowed; config.secrets empty = any), external_tool (an agent calling an MCP server's tool that " +
  "can change something — blocked by the app until that exact call is approved; config.tools: <server>/<tool>, globs allowed, empty = any; " +
  "read-only tools only when named exactly).";

const CONFIG_SCHEMA = {
  type: "object",
  description: "Action-specific settings: { branches: string[] } | { usd: number, requireWhenUnknown?: boolean } | { secrets: string[] } | { tools: string[] } | {}.",
  properties: {
    branches: { type: "array", items: { type: "string" } },
    usd: { type: "number", minimum: 0 },
    requireWhenUnknown: { type: "boolean" },
    secrets: { type: "array", items: { type: "string" } },
    tools: { type: "array", items: { type: "string" } },
  },
  additionalProperties: false,
};

const listRules: Tool = {
  name: "list_approval_rules",
  title: "List approval rules",
  access: "read",
  annotations: { readOnlyHint: true },
  description:
    "The rules that make risky actions wait for the user's approval, set globally or per agent (there are no per-repository " +
    "rules). Each rule has an id, scope (global | agent) with its agentId and targetName, action, effect (require = ask first; " +
    "allow = exempt from a broader require rule), config, note, enabled and a one-line description. The most specific matching " +
    "rule decides (agent > global; require beats allow within a scope). " + ACTIONS_DOC,
  inputSchema: {
    type: "object",
    properties: {
      scope: { type: "string", enum: [...RULE_SCOPES] },
      agentId: { type: "string", description: "Only this agent's rules." },
      action: { type: "string", enum: [...APPROVAL_ACTIONS] },
    },
    additionalProperties: false,
  },
  async handler(args) {
    return { rules: unwrap(await listApprovalRules(args as Record<string, unknown>)) };
  },
};

const createRule: Tool = {
  name: "create_approval_rule",
  title: "Create an approval rule",
  access: "write",
  annotations: { destructiveHint: false, idempotentHint: false },
  description:
    "Adds an approval rule. scope global (default, every task) or agent (agentId: that agent's tasks, in every repository it " +
    "works in). Repository-scoped rules no longer exist and are refused. effect require (default) or allow. " + ACTIONS_DOC +
    " Confirm the rule with the user before creating it.",
  inputSchema: {
    type: "object",
    properties: {
      scope: { type: "string", enum: [...RULE_SCOPES] },
      agentId: { type: "string" },
      action: { type: "string", enum: [...APPROVAL_ACTIONS] },
      effect: { type: "string", enum: [...RULE_EFFECTS] },
      config: CONFIG_SCHEMA,
      note: { type: "string", description: "Why the rule exists (shown with every request it raises)." },
      enabled: { type: "boolean" },
    },
    required: ["action"],
    additionalProperties: false,
  },
  async handler(args, ctx) {
    await assertNotAgentRun(ctx, "create_approval_rule");
    return unwrap(await createApprovalRule(args as Record<string, unknown>, ((ctx ?? {}) as Ctx).createdByUserId ?? null));
  },
};

const updateRule: Tool = {
  name: "update_approval_rule",
  title: "Update an approval rule",
  access: "write",
  annotations: { destructiveHint: false, idempotentHint: true },
  description: "Changes a rule's effect, config, note or enabled flag (omitted = unchanged). Its scope can't change — delete it and create a new one.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string" },
      effect: { type: "string", enum: [...RULE_EFFECTS] },
      config: CONFIG_SCHEMA,
      note: { type: ["string", "null"] },
      enabled: { type: "boolean" },
    },
    required: ["id"],
    additionalProperties: false,
  },
  async handler(args, ctx) {
    await assertNotAgentRun(ctx, "update_approval_rule");
    const { id, ...rest } = args as Record<string, unknown>;
    if (typeof id !== "string") throw new McpToolError("'id' is required.");
    return unwrap(await updateApprovalRule(id, rest));
  },
};

const deleteRule: Tool = {
  name: "delete_approval_rule",
  title: "Delete an approval rule",
  access: "write",
  annotations: { destructiveHint: true, idempotentHint: true },
  description: "Removes an approval rule. Requests it already raised stay in the decisions log. Confirm with the user first.",
  inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false },
  async handler(args, ctx) {
    await assertNotAgentRun(ctx, "delete_approval_rule");
    const id = (args as { id?: unknown }).id;
    if (typeof id !== "string") throw new McpToolError("'id' is required.");
    return { ok: true, ...unwrap(await deleteApprovalRule(id)) };
  },
};

const listDecisions: Tool = {
  name: "list_approval_decisions",
  title: "List approval requests and decisions",
  access: "read",
  annotations: { readOnlyHint: true },
  description:
    "The audit log of approval rules, newest first: every request a rule raised for a task — the action, what would happen (title, " +
    "details), why (reason, ruleIds), its status (pending | approved | rejected | cancelled), the decision note, who/where it was " +
    "decided (decidedVia) and when, and whether an approved grant was used (consumedAt). Pending ones can be decided with " +
    "decide_approval_request (or decide_inbox_item with id \"rule_approval:<id>\"). History includes requests raised by the " +
    "repository rules that no longer exist. repoUrl filters to requests for tasks on that repository.",
  inputSchema: {
    type: "object",
    properties: {
      status: { type: "string", enum: [...REQUEST_STATUSES, "decided", "all"] },
      taskId: { type: "string" },
      agentId: { type: "string" },
      repoUrl: { type: "string", description: "Only requests for tasks on this repository (any URL form)." },
      action: { type: "string", enum: [...APPROVAL_ACTIONS] },
      limit: { type: "number", minimum: 1, maximum: 500, description: "At most this many (default 100)." },
    },
    additionalProperties: false,
  },
  async handler(args) {
    return { requests: unwrap(await listApprovalRequests(args as Record<string, unknown>)) };
  },
};

const decideRequest: Tool = {
  name: "decide_approval_request",
  title: "Approve or reject an approval request",
  access: "write",
  annotations: { destructiveHint: false, idempotentHint: false },
  description:
    "Decides a pending request from list_approval_decisions, like Approve / Reject in the Inbox. approve lets the action happen (the " +
    "task carries on; an approved push is carried out as-is). reject needs a note: the task goes back to the agent with it (a " +
    "rejected cost approval cancels the task; rejected secrets are left out of the run). Never decide without the user's say-so.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Approval request id." },
      decision: { type: "string", enum: ["approve", "reject"] },
      note: { type: "string", description: "Notes for an approval; the reason for a rejection (required)." },
    },
    required: ["id", "decision"],
    additionalProperties: false,
  },
  async handler(args, ctx) {
    const a = args as { id?: unknown; decision?: unknown; note?: unknown };
    await assertNotSelfApproval(ctx, async () => {
      const r = typeof a.id === "string" ? await prisma.approvalRequest.findUnique({ where: { id: a.id }, select: { taskId: true, agentId: true } }) : null;
      return { taskId: r?.taskId ?? null, agentId: r?.agentId ?? null };
    }, "decide_approval_request");
    await assertNotAgentRun(ctx, "decide_approval_request");
    if (typeof a.id !== "string") throw new McpToolError("'id' is required.");
    const note = typeof a.note === "string" ? a.note : null;
    if (a.decision === "reject" && !note?.trim()) throw new McpToolError("A rejection needs a 'note' — the agent gets your reason.");
    const c = (ctx ?? {}) as Ctx;
    const result = await decideApprovalRequest(a.id, a.decision as "approve" | "reject", note, {
      userId: c.createdByUserId ?? null,
      via: c.via ?? (c.tokenName ? `MCP · ${c.tokenName}` : "MCP"),
    });
    if (!result.ok) throw new McpToolError(result.message);
    return { ok: true, ...result.value };
  },
};

export const APPROVAL_TOOLS: Tool[] = [listRules, createRule, updateRule, deleteRule, listDecisions, decideRequest];
