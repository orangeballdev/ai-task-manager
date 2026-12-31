// MCP tools for Agents — long-lived, goal-driven team members that own tasks (src/lib/agents.ts).
// Same service layer (src/lib/agents-store.ts) as /api/v1/agents* and the Agents page.
import { assertMayCreateTasks } from "./self-approval";
import { McpToolError, type McpToolDefinition } from "./protocol";
import {
  AGENT_STATUSES,
  AGENT_TRIGGERS,
  BUDGET_FIELDS,
  MAX_NEW_TASKS_PER_CYCLE_LIMIT,
  SETTABLE_AGENT_STATUSES,
  agentRunPermissionsRefusal,
  agentRunRulesRefusal,
  isOwnRunOf,
  parseStoredStringList,
  selfModificationRefusal,
} from "@/lib/agents";
import {
  DEFAULT_MEMORY_CAP_TOKENS,
  DEFAULT_MEMORY_EXPIRY_DAYS,
  MAX_MEMORY_CAP_TOKENS,
  MAX_MEMORY_EXPIRY_CYCLES,
  MAX_MEMORY_EXPIRY_DAYS,
  MIN_MEMORY_EXPIRY_DAYS,
  MAX_NOTE_CHARS,
  MAX_PINNED_CHARS,
  MIN_MEMORY_CAP_TOKENS,
  MIN_MEMORY_EXPIRY_CYCLES,
  noteActionDetail,
} from "@/lib/agent-memory";
import { getAgentMemory, proposeMemoryNote, updateAgentMemory, type MemoryServiceResult } from "@/lib/agent-memory-store";
import {
  decideSuggestion,
  getSelfReview,
  getSuggestion,
  listInstructionVersions,
  restoreInstructionVersion,
  runSelfReview,
  type ReviewServiceResult,
} from "@/lib/agent-self-review-store";
import { REPO_GIT_MODES, touchesBranchSettings } from "@/lib/task-branches";
import { CONNECTORS_ENABLED, CONNECTOR_TYPE_IDS } from "@/lib/connectors/registry";
import { prisma } from "@/lib/db";
import { toMcpServerSummary, type McpServerRow } from "@/lib/mcp-servers";
import { addVaultGrant, getVaultSecret, listVaultSecrets, removeVaultGrant } from "@/lib/vault/store";
import {
  agentRunCaller,
  agentSecretGrants,
  createAgent,
  cycleOfRun,
  deleteAgent,
  getAgent,
  giveAgentTask,
  listAgents,
  listCycles,
  listCyclesPage,
  pauseAgent,
  resumeAgent,
  recordMemoryAction,
  setAgentMetric,
  updateAgent,
  wakeAgent,
  type AgentDetails,
  type AgentServiceResult,
} from "@/lib/agents-store";

/** createdByUserId: the assistant's signed-in user. callerTaskId: the task run calling (per-run token). via: who's calling, for the Vault log. */
type Ctx = { createdByUserId?: string | null; callerTaskId?: string | null; via?: string };
type Tool = McpToolDefinition<unknown>;

function unwrap<T>(result: AgentServiceResult<T> | MemoryServiceResult<T> | ReviewServiceResult<T>): T {
  if (!result.ok) throw new McpToolError(`${result.message}${result.code === "not_found" ? " Use list_agents to see the ids." : ""}`);
  return result.value;
}

const userOf = (ctx: unknown): string | null => ((ctx ?? {}) as Ctx).createdByUserId ?? null;
const vaultActorOf = (ctx: unknown) => ({ userId: userOf(ctx), via: ((ctx ?? {}) as Ctx).via ?? "MCP" });

/**
 * Permissions guard: attaching MCP servers (connectors) to an agent, granting / revoking its Vault
 * secrets or choosing the branches it starts from and pushes to is refused for every agent run —
 * its own agent or any other — like approval rules.
 */
async function assertNotAgentRunPermissions(ctx: unknown, tool: string, what?: string): Promise<void> {
  const taskId = ((ctx ?? {}) as Ctx).callerTaskId;
  if (!taskId) return;
  const refusal = agentRunPermissionsRefusal(await agentRunCaller(taskId), tool, what);
  if (refusal) throw new McpToolError(refusal);
}

/**
 * The MCP tools call an agent's attached MCP servers `connectors` (in their arguments and their
 * results); the service layer and REST API call them `mcpServers`. While the older OAuth
 * connector types are switched on, those are `connectorTypes` here.
 */
function toAgentBody(args: Record<string, unknown>): Record<string, unknown> {
  const { connectors, connectorTypes, ...rest } = args;
  return {
    ...rest,
    ...(connectors !== undefined && { mcpServers: connectors }),
    ...(CONNECTORS_ENABLED && connectorTypes !== undefined && { connectors: connectorTypes }),
  };
}

/** An agent as the MCP tools return it: `connectors` = its attached MCP servers (see toAgentBody). */
function forMcp<T extends AgentDetails>(agent: T) {
  const { connectors: types, mcpServers, mcpServerIds: _ids, ...rest } = agent;
  void _ids;
  return { ...rest, connectors: mcpServers, ...(CONNECTORS_ENABLED && { connectorTypes: types }) };
}

/** unwrap() for create/update: the service names the field mcpServers; MCP callers sent connectors. */
function unwrapAgent<T>(result: AgentServiceResult<T>): T {
  if (!result.ok) throw new McpToolError(`${result.message.replace(/'mcpServers'/g, "'connectors'")}${result.code === "not_found" ? " Use list_agents to see the ids." : ""}`);
  return result.value;
}

const changesConnectors = (args: Record<string, unknown>) => args.connectors !== undefined || (CONNECTORS_ENABLED && args.connectorTypes !== undefined);

/** Refuses an agent run that sets what an agent may reach: its connectors or its branches. */
async function assertMaySetAccess(ctx: unknown, tool: string, args: Record<string, unknown>): Promise<void> {
  if (changesConnectors(args)) await assertNotAgentRunPermissions(ctx, tool);
  if (Array.isArray(args.repos) && args.repos.some(touchesBranchSettings)) {
    await assertNotAgentRunPermissions(ctx, tool, "give branch settings (a repository's baseBranch, afterCompletion, targetBranch)");
  }
}

/**
 * Self-modification guard. Agent runs connect to this app's own MCP server; the worker hands
 * each run a per-run MCP token tied to its task (src/lib/mcp/run-tokens.ts), which /api/mcp
 * passes on as ctx.callerTaskId. A call from a task owned by the target agent (directly or via
 * a parent task), or from any agent's cycle run, may not change that agent's budgets, status,
 * rules, pinned facts, memory settings or permissions — those tools throw instead. (Its learned
 * notes it writes through propose_memory_note, under the agent's requireMemoryApproval.)
 */
export async function assertNotSelfModifying(ctx: unknown, agentId: unknown, tool: string): Promise<void> {
  const taskId = ((ctx ?? {}) as Ctx).callerTaskId;
  if (!taskId) return;
  const target = typeof agentId === "string" ? agentId.trim() : "";
  const refusal = selfModificationRefusal(await agentRunCaller(taskId), target, tool);
  if (refusal) throw new McpToolError(refusal);
}

/** The editable fields, shared by create_agent and update_agent. */
const AGENT_FIELDS = {
  name: { type: "string", description: "Short name, e.g. \"Docs keeper\"." },
  goal: { type: "string", description: "What the agent works toward: long-lived, e.g. \"Every public API endpoint is documented\"." },
  successMetric: { type: "string", description: "How success is measured, in words." },
  metricTarget: { type: ["number", "null"], description: "Optional numeric target for the metric." },
  metricCurrent: { type: ["number", "null"], description: "Latest measured value (cycles update it too)." },
  instructions: { type: "string", description: "Role and standing instructions for every cycle." },
  repos: {
    type: ["array", "null"],
    items: {
      anyOf: [
        { type: "string" },
        {
          type: "object",
          properties: {
            url: { type: "string", description: "Git URL, or the name of a saved or recently used repository." },
            alias: { type: "string" },
            baseBranch: { type: ["string", "null"], description: "Branch this agent's runs start from (clone); its planning cycles read it too. null = the repository's saved default." },
            afterCompletion: {
              type: ["string", "null"],
              enum: [...REPO_GIT_MODES, null],
              description: "Where its finished work goes: 'branch' (a new agent branch), 'target' (works on and pushes to targetBranch), 'main' (the base branch from Settings → Git) or 'pr' (new branch + pull request). null = the repository's saved default.",
            },
            targetBranch: { type: ["string", "null"], description: "The existing branch to push to; required with afterCompletion 'target' (giving only this implies 'target')." },
          },
          required: ["url"],
        },
      ],
    },
    description:
      "Limit the agent to these repositories: names of saved or recently used ones, URLs, or { url, alias, baseBranch, afterCompletion, targetBranch }. " +
      "Usually leave it out (or null): the agent then works out the repositories from its goal and instructions, choosing among the saved and recently used ones. " +
      "baseBranch / afterCompletion / targetBranch are this agent's own branch settings for that repository, used for every task it gets unless the task says " +
      "otherwise; unset, the repository's saved defaults apply (an agent not limited to repositories always uses those). To keep an agent on its own branch, set " +
      "baseBranch and targetBranch to it with afterCompletion 'target'; the branch must exist, or its tasks fail. On update the list replaces the repositories, but " +
      "one that stays keeps the branch settings you leave out, and null clears one. Tasks that already exist keep their branches. Branch settings are refused when " +
      "called from any agent's run.",
  },
  connectors: {
    anyOf: [
      { type: "array", items: { type: "string" } },
      { type: "null" },
      {
        type: "object",
        properties: { add: { type: "array", items: { type: "string" } }, remove: { type: "array", items: { type: "string" } } },
        additionalProperties: false,
      },
    ],
    description:
      "MCP servers (Settings → MCP Servers) attached to the agent, by id or name (list_mcp_servers). A list replaces the " +
      "attached ones (null or [] detaches all); { add: [...], remove: [...] } attaches or detaches some and keeps the rest. " +
      "Every server named must exist. Its runs (cycles and the tasks it owns) get these servers on top of the ones enabled " +
      "for every task, even a server that is switched off for everyone else. Refused when called from any agent's run.",
  },
  ...(CONNECTORS_ENABLED && { connectorTypes: { type: ["array", "null"], items: { type: "string", enum: [...CONNECTOR_TYPE_IDS] }, description: "Account connectors (the Connectors & Vault page) its runs may use." } }),
  teamId: { type: ["string", "null"], description: "Team pipeline the tasks it creates run through (list_teams); null = a single agent." },
  schedule: { type: ["string", "null"], description: "Cron expression for scheduled wakes, e.g. \"0 9 * * 1-5\"; null = triggers / wake_agent only." },
  triggers: { type: ["array", "null"], items: { type: "string", enum: [...AGENT_TRIGGERS] }, description: "Events that wake it: one of its tasks finished or failed, or one of its proposals was decided." },
  budgets: {
    type: ["object", "null"],
    properties: Object.fromEntries(Object.keys(BUDGET_FIELDS).map((k) => [k, { type: ["integer", "null"], minimum: 1 }])),
    additionalProperties: false,
    description:
      "Hard token limits (null = none; agents have no money limits): perCycleTokens caps one wake's triage + planning run; " +
      "perWeekTokens a rolling 7 days; perGoalTokens all-time. Usage counts every task the agent owns (input, output and cache writes, not cache reads). When one is reached the agent " +
      "stops, its queued tasks are parked and its status becomes blocked. On update, only the keys given change; null clears all.",
  },
  maxNewTasksPerCycle: { type: "number", minimum: 1, maximum: MAX_NEW_TASKS_PER_CYCLE_LIMIT, description: "Tasks + proposals one cycle may create (default 3)." },
  triageEnabled: { type: "boolean", description: "Cheap triage call on the fast model first; the strong-tier planning run only starts when it finds work (default true)." },
  requireTaskApproval: { type: "boolean", description: "Ask before creating tasks: every task a cycle plans waits on the agent's Approvals tab (list_task_proposals, plannedTask: true) and is only created once the user approves it (default false: tasks are created and start right away). Tasks the user gives it (give_agent_task) are not affected." },
  requireMemoryApproval: { type: "boolean", description: "Ask before remembering: the notes the agent writes for itself, and its self-review's changes to them, wait for the user's approval (default false: it saves and corrects its own learned notes right away; the user can edit or delete them on its Memory tab). Pinned facts are always the user's. Notes already waiting stay waiting when this is switched off." },
  memoryCapTokens: {
    type: "number", minimum: MIN_MEMORY_CAP_TOKENS, maximum: MAX_MEMORY_CAP_TOKENS,
    description: `Hard cap on the total size of its learned notes, in tokens (default ${DEFAULT_MEMORY_CAP_TOKENS}).`,
  },
  memoryExpiryDays: {
    type: "number", minimum: MIN_MEMORY_EXPIRY_DAYS, maximum: MAX_MEMORY_EXPIRY_DAYS,
    description: `A learned note no planning cycle uses for this many days is forgotten (default ${DEFAULT_MEMORY_EXPIRY_DAYS}, long enough for monthly work).`,
  },
  memoryExpiryCycles: {
    type: "number", minimum: MIN_MEMORY_EXPIRY_CYCLES, maximum: MAX_MEMORY_EXPIRY_CYCLES,
    description: "Deprecated: use memoryExpiryDays. Still accepted: converted to days using the agent's usual time between scheduled wakes (1 day per cycle without a schedule).",
  },
  selfReviewEnabled: {
    type: "boolean",
    description: "Weekly self-review (default true): the agent looks at the feedback its work got and suggests edits to its own instructions and learned notes. Instruction edits always wait in the Inbox for the user's approval; note changes do too when requireMemoryApproval is on or they loosen a restriction, and are applied right away otherwise.",
  },
} as const;

const listAgentsTool: Tool = {
  name: "list_agents",
  title: "List agents",
  access: "read",
  annotations: { readOnlyHint: true },
  description:
    "Agents are long-lived, goal-driven team members that own tasks. Each wake (cron schedule, an event trigger or wake_agent) is " +
    "ONE short cycle: a cheap triage call on the fast model, then, only if there's work, a read-only planning run on the strong " +
    "tier that creates up to maxNewTasksPerCycle tasks (owned by the agent) or proposals (list_task_proposals). Returns every " +
    "agent with its status, budgets, spend this week and toward the goal, open task count, next scheduled wake and last cycle, plus " +
    "liveStatus (the derived live status: state working, idle, needs_you or blocked, its label and detail, e.g. \"Weekly budget " +
    "reached\" or \"next run in 3h\"), waiting (what needs the user's decision, each item once: approvals (its Approvals tab, proposals and planned tasks included), memoryNotes, other (flagged runs, only in the Inbox) and total), inboxCount (its open Inbox items that need a decision; list_inbox with agent: <id> lists them, along with its latest update; proposals and memory notes aren't in the Inbox), reviewCount (its finished tasks in In Review, which aren't either), connectors " +
    "(the MCP servers attached to it: id, name, transport, url, enabled, authStatus) and secrets (the Vault secrets granted to it: " +
    "names and env vars, never values). Each entry of repos carries the agent's own branch settings for it (baseBranch, afterCompletion, " +
    "targetBranch); a missing one means the repository's saved default.",
  inputSchema: {
    type: "object",
    properties: { status: { type: "string", enum: [...AGENT_STATUSES], description: "Only agents in this status." } },
    additionalProperties: false,
  },
  async handler(args) {
    return { agents: unwrap(await listAgents(args as Record<string, unknown>)).map(forMcp) };
  },
};

const getAgentTool: Tool = {
  name: "get_agent",
  title: "Get an agent and its recent cycles",
  access: "read",
  annotations: { readOnlyHint: true },
  description:
    "One agent in full (goal, metric, instructions, memory counts, budgets, spend) with its open tasks and last 5 cycles. With " +
    "cycles: true, returns its cycle history instead, each with the trigger, the inputs summary it was given, the triage verdict, " +
    "the actions it took (tasks/proposals created, memory/metric updates), its full summary, the short update it sent to the Inbox (update, null when it had nothing to report) and its cost. Like list_agents, the agent carries its " +
    "derived liveStatus, waiting (what needs the user's decision), inboxCount (open Inbox items that need a decision), connectors (attached MCP servers) and secrets (granted Vault secret names), and " +
    "repos carries its own branch settings (baseBranch, afterCompletion, targetBranch; a missing one = the repository's saved default).",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Agent id (list_agents)." },
      cycles: { type: "boolean", description: "Return the cycle history (with inputs) instead." },
      limit: { type: "number", minimum: 1, maximum: 100, description: "With cycles: at most this many (default 20)." },
    },
    required: ["id"],
    additionalProperties: false,
  },
  async handler(args) {
    if (args.cycles === true) return { cycles: unwrap(await listCycles(args.id, { limit: args.limit })) };
    return forMcp(unwrap(await getAgent(args.id)));
  },
};

const createAgentTool: Tool = {
  name: "create_agent",
  title: "Create an agent",
  access: "write",
  annotations: { destructiveHint: false, idempotentHint: false },
  description:
    "Creates a goal-driven agent. name and goal are required. Give it a schedule (cron) and/or triggers so it wakes on its " +
    "own, or wake it with wake_agent. Set budgets; they're enforced hard. The tasks it creates use its repos and team, and " +
    "its runs get the MCP servers in connectors. Grant it Vault secrets with grant_agent_secret. Setting connectors or a " +
    "repository's branch settings is refused when called from an agent's run.",
  inputSchema: { type: "object", properties: { ...AGENT_FIELDS }, required: ["name", "goal"], additionalProperties: false },
  async handler(args, ctx) {
    await assertMaySetAccess(ctx, "create_agent", args);
    return { created: true, agent: forMcp(unwrapAgent(await createAgent(toAgentBody(args), userOf(ctx), undefined, userOf(ctx) ?? "mcp"))) };
  },
};

const updateAgentTool: Tool = {
  name: "update_agent",
  title: "Update an agent",
  access: "write",
  annotations: { destructiveHint: false, idempotentHint: true },
  description:
    `Changes any of an agent's fields (only those given). status: ${SETTABLE_AGENT_STATUSES.join(" | ")}; paused stops ` +
    "scheduled and triggered wakes (wake_agent still works); set active to resume a blocked agent after raising its budget. " +
    "Prefer pause_agent / resume_agent / set_agent_metric for those changes. connectors attaches / detaches MCP servers " +
    "(a list replaces them, { add, remove } edits them). Refused when called from a run of this agent; changing connectors " +
    "or a repository's branch settings is refused from any agent's run.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Agent id." },
      ...AGENT_FIELDS,
      status: { type: "string", enum: [...SETTABLE_AGENT_STATUSES] },
    },
    required: ["id"],
    additionalProperties: false,
  },
  async handler(args, ctx) {
    await assertNotSelfModifying(ctx, args.id, "update_agent");
    await assertMaySetAccess(ctx, "update_agent", args);
    const { id, ...body } = args;
    return { updated: true, agent: forMcp(unwrapAgent(await updateAgent(id, toAgentBody(body), undefined, userOf(ctx) ?? "mcp"))) };
  },
};

const wakeAgentTool: Tool = {
  name: "wake_agent",
  title: "Wake an agent now",
  access: "write",
  annotations: { destructiveHint: false, idempotentHint: false },
  description:
    "Queues one cycle now (the worker runs it within about 30 s): triage, then a planning run if there's work. Works on paused " +
    "agents too. Refused while a cycle is in flight, once the goal is reached, or while a budget is used up (the agent is then " +
    "blocked). Follow it with list_agent_cycles or get_agent (cycles: true) to see what it did. Refused when called from a run of this agent.",
  inputSchema: { type: "object", properties: { id: { type: "string", description: "Agent id." } }, required: ["id"], additionalProperties: false },
  async handler(args, ctx) {
    // Waking can also lift a block (status → active), and a run waking its own agent would loop.
    await assertNotSelfModifying(ctx, args.id, "wake_agent");
    return { woken: true, cycle: unwrap(await wakeAgent(args.id, { trigger: "manual" })) };
  },
};

const giveAgentTaskTool: Tool = {
  name: "give_agent_task",
  title: "Give an agent a one-off task",
  access: "write",
  annotations: { destructiveHint: false, idempotentHint: false },
  description:
    "Gives an agent one specific task, outside its schedule and goal planning. It runs right away unless autoStart is false (no triage or planning) with " +
    "the agent's instructions, memory, repositories, team, MCP servers and secrets, and counts toward its token budgets. Use this when the user " +
    "asks a named agent to do something; use wake_agent to let it decide its own next step, and create_task with agentId for full control of " +
    "the task's settings. Works on a paused or completed agent; refused while a budget is used up. " +
    "Returns the task: follow it with get_task. Refused when called from a run of this agent.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Agent id (list_agents)." },
      description: { type: "string", description: "What to do: specific and self-contained, the agent sees nothing of this conversation." },
      title: { type: "string", description: "Short title (default: the start of the description)." },
      context: { type: "string", description: "Extra background for this task." },
      repos: {
        type: "array",
        items: { type: "string" },
        description: "Repositories to work in, by name or URL: among the agent's own if it is limited to some, else saved or recently used ones. Omit to use the ones the task names, else the agent's; [] = none.",
      },
      outputType: { type: "string", enum: ["repository", "result"], description: "result = only report back, change no code (always the case without a repository). Default: repository." },
      autoStart: { type: "boolean", description: "false = leave it in the backlog until started (start_task). Default true." },
    },
    required: ["id", "description"],
    additionalProperties: false,
  },
  async handler(args, ctx) {
    // A run giving its own agent more work would loop.
    await assertNotSelfModifying(ctx, args.id, "give_agent_task");
    await assertMayCreateTasks(ctx, "give_agent_task", args);
    const { id, ...body } = args;
    return { created: true, task: unwrap(await giveAgentTask(id, body, { createdByUserId: userOf(ctx) })) };
  },
};

const deleteAgentTool: Tool = {
  name: "delete_agent",
  title: "Delete an agent",
  access: "write",
  annotations: { destructiveHint: true, idempotentHint: true },
  description:
    "Deletes an agent and its cycle history. The tasks and proposals it created are kept (no longer owned by an agent). " +
    "Confirm with the user first. Refused when called from a run of this agent.",
  inputSchema: { type: "object", properties: { id: { type: "string", description: "Agent id." } }, required: ["id"], additionalProperties: false },
  async handler(args, ctx) {
    await assertNotSelfModifying(ctx, args.id, "delete_agent");
    return unwrap(await deleteAgent(args.id));
  },
};


const ID_ONLY: Tool["inputSchema"] = { type: "object", properties: { id: { type: "string", description: "Agent id (list_agents)." } }, required: ["id"], additionalProperties: false };

const pauseAgentTool: Tool = {
  name: "pause_agent",
  title: "Pause an agent",
  access: "write",
  annotations: { destructiveHint: false, idempotentHint: true },
  description:
    "Pauses an agent: no scheduled or event-triggered wakes until resume_agent (a cycle already running finishes; wake_agent " +
    "still works). Its tasks keep running. Works from any status; pausing a paused agent changes nothing.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Agent id (list_agents)." },
      reason: { type: "string", description: "Why (shown as the agent's status reason)." },
    },
    required: ["id"],
    additionalProperties: false,
  },
  async handler(args) {
    return { paused: true, agent: forMcp(unwrap(await pauseAgent(args.id, { reason: args.reason }))) };
  },
};

const resumeAgentTool: Tool = {
  name: "resume_agent",
  title: "Resume an agent",
  access: "write",
  annotations: { destructiveHint: false, idempotentHint: true },
  description:
    "Sets a paused or blocked agent active again so its schedule and triggers wake it. A blocked agent is only resumed when its " +
    "budgets now allow it: raise the budget with update_agent first (or wait for the weekly window); otherwise it's refused " +
    "and stays blocked. A completed agent is refused (set status active with update_agent). Confirm with the user first. " +
    "Refused when called from a run of this agent.",
  inputSchema: ID_ONLY,
  async handler(args, ctx) {
    await assertNotSelfModifying(ctx, args.id, "resume_agent");
    return { resumed: true, agent: forMcp(unwrap(await resumeAgent(args.id))) };
  },
};

const setAgentMetricTool: Tool = {
  name: "set_agent_metric",
  title: "Set an agent's metric value",
  access: "write",
  annotations: { destructiveHint: false, idempotentHint: true },
  description:
    "Records the latest measured value of an agent's success metric (metricCurrent; null clears it), with an optional note kept " +
    "on the agent (metricNote, e.g. where the number came from) and the time it was set. The next cycle sees the new value.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Agent id (list_agents)." },
      value: { type: ["number", "null"], description: "The current value; null clears it." },
      note: { type: "string", maxLength: 1000, description: "Optional note recorded with the value." },
    },
    required: ["id", "value"],
    additionalProperties: false,
  },
  async handler(args) {
    const agent = unwrap(await setAgentMetric(args.id, { value: args.value, note: args.note }));
    return {
      updated: true,
      agent: { id: agent.id, name: agent.name, successMetric: agent.successMetric, metricTarget: agent.metricTarget, metricCurrent: agent.metricCurrent, metricNote: agent.metricNote, metricUpdatedAt: agent.metricUpdatedAt },
    };
  },
};

const listAgentCyclesTool: Tool = {
  name: "list_agent_cycles",
  title: "List an agent's cycles with their cost",
  access: "read",
  annotations: { readOnlyHint: true },
  description:
    "An agent's cycles (each wake), newest first, paged: id, trigger, status, triage verdict, model tier, planning task id, " +
    "number of actions, summary, update (the short one shown in the Inbox, null when there was nothing to report), error, and the cost of each (costUsd = triage call + planning run; triageCostUsd; tokens). " +
    "Also the total matching and their total cost. Page with offset → nextOffset. get_agent (cycles: true) returns full " +
    "cycles with their inputs and actions.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Agent id (list_agents)." },
      status: { type: "string", description: "Only cycles in this status (queued, triaging, idle, planning, processing, completed, blocked, failed)." },
      limit: { type: "integer", minimum: 1, maximum: 100, description: "Default 20." },
      offset: { type: "integer", minimum: 0, description: "For paging. Default 0." },
    },
    required: ["id"],
    additionalProperties: false,
  },
  async handler(args) {
    return unwrap(await listCyclesPage(args.id, { limit: args.limit, offset: args.offset, status: args.status }));
  },
};

const MEMORY_INTRO =
  "An agent's memory is small on purpose: pinned facts (written by the user, permanent until edited) and learned notes " +
  "(written by the agent, saved right away unless its requireMemoryApproval setting is on, when each waits for the user's " +
  "approval on its Memory tab; capped in total size, and forgotten after " +
  "a number of days in which no cycle used them, 60 by default). Both are injected into every cycle as one compact block. " +
  "Task history and logs are NOT memory; they stay searchable with list_tasks / get_task.";

const getAgentMemoryTool: Tool = {
  name: "get_agent_memory",
  title: "Get an agent's memory",
  access: "read",
  annotations: { readOnlyHint: true },
  description:
    `${MEMORY_INTRO} Returns the pinned facts, the learned notes (each with its size, when it was last used and how ` +
    "many more unused days it survives, expiresInDays), the notes waiting for approval, usage against the cap, and the exact block the next cycle starts with.",
  inputSchema: { type: "object", properties: { id: { type: "string", description: "Agent id (list_agents)." } }, required: ["id"], additionalProperties: false },
  async handler(args) {
    return unwrap(await getAgentMemory(args.id));
  },
};

const updateAgentMemoryTool: Tool = {
  name: "update_agent_memory",
  title: "Update an agent's memory",
  access: "write",
  annotations: { destructiveHint: true, idempotentHint: false },
  description:
    `${MEMORY_INTRO} Applies any of these at once, all-or-nothing: settings (capTokens, expiryDays), new pinned facts ` +
    "(addPinned), edits to any note (edit), deletes (delete; also discards a pending note) and approvals of pending notes " +
    "(approve, optionally with edited text). Refused when the learned notes would exceed the cap; delete or " +
    "shorten notes first. Note ids come from get_agent_memory. For the user's own changes: refused when called from a run " +
    "of this agent, which adds and corrects its learned notes with propose_memory_note.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Agent id." },
      capTokens: { type: "number", minimum: MIN_MEMORY_CAP_TOKENS, maximum: MAX_MEMORY_CAP_TOKENS, description: "Hard cap on the learned notes, in tokens." },
      expiryDays: { type: "number", minimum: MIN_MEMORY_EXPIRY_DAYS, maximum: MAX_MEMORY_EXPIRY_DAYS, description: "Days without being used before a learned note is forgotten." },
      expiryCycles: { type: "number", minimum: MIN_MEMORY_EXPIRY_CYCLES, maximum: MAX_MEMORY_EXPIRY_CYCLES, description: "Deprecated: use expiryDays. Converted to days using the agent's usual time between scheduled wakes." },
      addPinned: { type: "array", items: { type: "string", maxLength: MAX_PINNED_CHARS }, description: "New pinned facts, e.g. \"Use the Stripe connector for billing questions\"." },
      edit: {
        type: "array",
        items: { type: "object", properties: { id: { type: "string" }, text: { type: "string" } }, required: ["id", "text"], additionalProperties: false },
        description: "New text for existing notes (pinned or learned).",
      },
      delete: { type: "array", items: { type: "string" }, description: "Note ids to delete (or pending notes to discard)." },
      approve: {
        type: "array",
        items: { anyOf: [{ type: "string" }, { type: "object", properties: { id: { type: "string" }, text: { type: "string" } }, required: ["id"], additionalProperties: false }] },
        description: "Pending learned notes to keep: ids, or { id, text } to approve an edited version.",
      },
    },
    required: ["id"],
    additionalProperties: false,
  },
  async handler(args, ctx) {
    await assertNotSelfModifying(ctx, args.id, "update_agent_memory");
    const { id, ...body } = args;
    return { updated: true, memory: unwrap(await updateAgentMemory(id, body)) };
  },
};

const proposeMemoryNoteTool: Tool = {
  name: "propose_memory_note",
  title: "Add or update an agent's memory note",
  access: "write",
  annotations: { destructiveHint: true, idempotentHint: false },
  description:
    `${MEMORY_INTRO} Adds one learned note, or with noteId replaces the text of one the agent already has ` +
    "(correct an outdated note instead of adding a similar one). It is active at once and part of the next cycle's memory; with the agent's " +
    "requireMemoryApproval on, a new note waits for the user's approval instead and noteId is refused. A run can only " +
    "do this for its own agent: a note for another agent always waits for approval. Pinned facts can't be changed here. " +
    `Keep it to one durable lesson that will change future cycles (at most ${MAX_NOTE_CHARS} characters), never task ` +
    "status or history. Refused for a duplicate, when the learned notes would pass the memory cap (nothing is deleted to make room), or when too many notes are already waiting. Returns outcome: saved, updated or proposed (waiting for approval).",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Agent id." },
      text: { type: "string", maxLength: MAX_NOTE_CHARS, description: "The note (with noteId: its complete new text)." },
      reason: { type: "string", description: "Why it is worth remembering, or what changed (shown to the user)." },
      noteId: { type: "string", description: "Replace this learned note of the agent instead of adding one (the id in brackets in its memory, or from get_agent_memory)." },
    },
    required: ["id", "text"],
    additionalProperties: false,
  },
  async handler(args, ctx) {
    const agentId = typeof args.id === "string" ? args.id.trim() : "";
    const caller = await agentRunCaller(((ctx ?? {}) as Ctx).callerTaskId);
    // A task run writes only its own agent's memory; for any other agent the user decides.
    const own = !!caller && isOwnRunOf(caller, agentId);
    const cycle = own ? await cycleOfRun(caller, agentId) : null;
    const result = await proposeMemoryNote(agentId, { text: args.text, reason: args.reason, noteId: args.noteId }, { cycleId: cycle?.id, needsApproval: !!caller && !own });
    // The user sees what its runs did to its memory in the cycle's actions.
    if (own && result.ok) await recordMemoryAction(caller, agentId, { detail: noteActionDetail(result.value.outcome, result.value.note.text) });
    else if (own && !result.ok && result.code === "memory_full") await recordMemoryAction(caller, agentId, { detail: `Memory note not ${args.noteId ? "updated" : "saved"}: ${result.message}`, warning: true });
    const { outcome, note } = unwrap(result);
    return { outcome, proposed: outcome === "proposed", note };
  },
};

// ---------------------------------------------------------------------------------------
// Learning from feedback: the weekly self-review, its suggestions and instruction versions
// ---------------------------------------------------------------------------------------

const SELF_REVIEW_INTRO =
  "About once a week (when selfReviewEnabled) an agent reviews the feedback its work got from the user (proposals accepted " +
  "or dismissed and why, review comments, approvals with and without changes, failed tasks) and proposes edits to its own " +
  "instructions or learned notes. Instruction edits always wait for the user's approval (Inbox items of kind agent_suggestion). " +
  "Note changes wait too when the agent's requireMemoryApproval is on or they loosen a restriction; otherwise they are applied right away (decidedBy: auto).";

/** Deciding suggestions and restoring versions is the user's call: refused for every task run (agent or not). */
async function assertNotAgentRunDecision(ctx: unknown, tool: string): Promise<void> {
  const taskId = ((ctx ?? {}) as Ctx).callerTaskId;
  if (!taskId) return;
  const what = "approve or reject an agent's self-review suggestions or restore its instructions";
  // Agent runs get the usual refusal; any other task run is refused too — only the user decides.
  const refusal = agentRunRulesRefusal(await agentRunCaller(taskId), tool, what)
    ?? `${tool} refused: this MCP session belongs to task ${taskId}. Task runs can't ${what}. Ask the user to do it.`;
  throw new McpToolError(refusal);
}

const listAgentReviewsTool: Tool = {
  name: "list_agent_reviews",
  title: "List an agent's self-reviews and suggestions",
  access: "read",
  annotations: { readOnlyHint: true },
  description:
    `${SELF_REVIEW_INTRO} Returns whether it's on, the last and next review, recent reviews (status, summary, feedback ` +
    "count, tokens and cost), pending suggestions (with explanation, evidence, before/after text or note changes, and " +
    "weakensRestriction when it would loosen a rule), decided ones (approved / rejected with reason / stale) and the " +
    "instruction versions.",
  inputSchema: {
    type: "object",
    properties: { id: { type: "string", description: "Agent id (list_agents)." }, limit: { type: "number", minimum: 1, maximum: 50, description: "Reviews to return (default 10)." } },
    required: ["id"],
    additionalProperties: false,
  },
  async handler(args) {
    return unwrap(await getSelfReview(args.id, { limit: args.limit }));
  },
};

const reviewAgentNowTool: Tool = {
  name: "review_agent_now",
  title: "Run an agent's self-review now",
  access: "write",
  annotations: { destructiveHint: false, idempotentHint: false },
  description:
    `${SELF_REVIEW_INTRO} Runs one now (it waits for the model, usually under a minute). Skipped without a model call when ` +
    "there's no new feedback since the last review, too many suggestions still wait, or the token budget can't cover it. " +
    "Its tokens count toward the agent's budgets. Refused when called from a run of this agent.",
  inputSchema: { type: "object", properties: { id: { type: "string", description: "Agent id." } }, required: ["id"], additionalProperties: false },
  async handler(args, ctx) {
    await assertNotSelfModifying(ctx, args.id, "review_agent_now");
    return { review: unwrap(await runSelfReview(args.id, { trigger: "manual" })) };
  },
};

const decideAgentSuggestionTool: Tool = {
  name: "decide_agent_suggestion",
  title: "Approve or reject an agent's self-review suggestion",
  access: "write",
  annotations: { destructiveHint: true, idempotentHint: false },
  description:
    `${SELF_REVIEW_INTRO} Approve applies it (optionally with edited text: for an instructions edit the complete new text, ` +
    "for a notes change the new wording of the note it edits) and saves a new instructions version; reject takes an optional " +
    "reason the next review sees, and the agent won't propose the same change again without new evidence. A suggestion whose " +
    "instructions or notes changed since it was made is out of date (stale) and is never applied over the newer text. Ask the " +
    "user before approving, and point out weakensRestriction. Refused for every task run.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Suggestion id (list_agent_reviews or list_inbox; the part after agent_suggestion:)." },
      decision: { type: "string", enum: ["approve", "reject"] },
      text: { type: "string", description: "approve: the edited text to apply instead of the proposal." },
      reason: { type: "string", description: "reject: why (optional)." },
    },
    required: ["id", "decision"],
    additionalProperties: false,
  },
  async handler(args, ctx) {
    await assertNotAgentRunDecision(ctx, "decide_agent_suggestion");
    const id = typeof args.id === "string" ? args.id.replace(/^agent_suggestion:/, "") : args.id;
    const found = unwrap(await getSuggestion(id));
    // The agent that produced it can't decide it from its own runs either (covered above, kept explicit).
    await assertNotSelfModifying(ctx, found.agentId, "decide_agent_suggestion");
    return { decided: true, suggestion: unwrap(await decideSuggestion(id, { decision: args.decision, text: args.text, reason: args.reason }, userOf(ctx) ?? "mcp")) };
  },
};

const listInstructionVersionsTool: Tool = {
  name: "list_agent_instruction_versions",
  title: "List an agent's instruction versions",
  access: "read",
  annotations: { readOnlyHint: true },
  description:
    "Every version of an agent's instructions, newest first: manual edits, approved self-review suggestions and restores, " +
    "each with who made it (source, actor) and whether it is the current text. Restore one with restore_agent_instructions.",
  inputSchema: {
    type: "object",
    properties: { id: { type: "string", description: "Agent id." }, limit: { type: "number", minimum: 1, maximum: 100, description: "At most this many (default 30)." } },
    required: ["id"],
    additionalProperties: false,
  },
  async handler(args) {
    return unwrap(await listInstructionVersions(args.id, { limit: args.limit }));
  },
};

const restoreInstructionsTool: Tool = {
  name: "restore_agent_instructions",
  title: "Restore an earlier version of an agent's instructions",
  access: "write",
  annotations: { destructiveHint: true, idempotentHint: false },
  description:
    "Makes an earlier version (list_agent_instruction_versions) the agent's instructions again, saved as a new version so it " +
    "can be undone. Pending self-review suggestions made against the replaced text become out of date. Refused for every task run.",
  inputSchema: {
    type: "object",
    properties: { id: { type: "string", description: "Agent id." }, versionId: { type: "string", description: "The version to restore." } },
    required: ["id", "versionId"],
    additionalProperties: false,
  },
  async handler(args, ctx) {
    await assertNotAgentRunDecision(ctx, "restore_agent_instructions");
    return { restored: true, ...unwrap(await restoreInstructionVersion(args.id, args.versionId, userOf(ctx) ?? "mcp")) };
  },
};

// ---------------------------------------------------------------------------------------
// What an agent may reach: MCP servers (connectors) and Vault secrets
// ---------------------------------------------------------------------------------------

const listMcpServersTool: Tool = {
  name: "list_mcp_servers",
  title: "List the configured MCP servers (connectors)",
  access: "read",
  annotations: { readOnlyHint: true },
  description:
    "The MCP servers configured in Settings → MCP Servers: the connectors an agent can be given with create_agent / " +
    "update_agent connectors. Each has its id, name, description, transport, url (remote) or command (local, without its " +
    "arguments), enabled (enabled servers go to every task run), authType, authStatus (none | signed_in | sign_in_required | " +
    "expired | auth_required), the last connection test and attachedAgents (the agents it is attached to). Never returns " +
    "credentials: no headers, env, arguments or tokens.",
  inputSchema: {
    type: "object",
    properties: { agentId: { type: "string", description: "Only the servers attached to this agent." } },
    additionalProperties: false,
  },
  async handler(args) {
    const [rows, agents] = await Promise.all([
      prisma.mcpServer.findMany({ orderBy: { name: "asc" } }) as Promise<McpServerRow[]>,
      prisma.agent.findMany({ select: { id: true, name: true, mcpServers: true }, orderBy: { createdAt: "asc" } }) as Promise<{ id: string; name: string; mcpServers: string | null }[]>,
    ]);
    const agentId = typeof args.agentId === "string" ? args.agentId.trim() : "";
    if (agentId && !agents.some((a) => a.id === agentId)) throw new McpToolError(`No agent with id '${agentId}'. Use list_agents to see the ids.`);
    const now = new Date();
    const servers = rows
      .map((row) => ({
        ...toMcpServerSummary(row, now),
        attachedAgents: agents.filter((a) => parseStoredStringList(a.mcpServers).includes(row.id)).map((a) => ({ id: a.id, name: a.name })),
      }))
      .filter((s) => !agentId || s.attachedAgents.some((a) => a.id === agentId));
    return { servers, total: servers.length };
  },
};

const listSecretsTool: Tool = {
  name: "list_secrets",
  title: "List Vault secrets (names only)",
  access: "read",
  annotations: { readOnlyHint: true },
  description:
    "The secrets in the Vault (the Vault page, /vault), by name, never their values or any part of them. Each has its name, " +
    "kind (api_key | generic | login), description, envVar (the env var runs get it as), requireApproval, hasValue, and " +
    "grants (who may use it: scope task | agent, the task or agent id and its title / name, an env var override). " +
    "grant_agent_secret and revoke_agent_secret change an agent's grants. With agentId: only the secrets granted to that agent.",
  inputSchema: {
    type: "object",
    properties: { agentId: { type: "string", description: "Only the secrets granted to this agent." } },
    additionalProperties: false,
  },
  async handler(args) {
    const agentId = typeof args.agentId === "string" ? args.agentId.trim() : "";
    const secrets = (await listVaultSecrets())
      .filter((s) => !agentId || s.grants.some((g) => g.scope === "agent" && g.agentId === agentId))
      .map((s) => ({
        id: s.id,
        name: s.name,
        kind: s.kind,
        description: s.description,
        envVar: s.envVar,
        requireApproval: s.requireApproval,
        hasValue: s.hasValue,
        lastUsedAt: s.lastUsedAt,
        grants: s.grants.map((g) => ({ id: g.id, scope: g.scope, taskId: g.taskId, agentId: g.agentId, label: g.label, envVar: g.envVar })),
      }));
    return { secrets, total: secrets.length };
  },
};

/** The secret an argument names — by id or name — or a tool error. */
async function findSecret(ref: unknown) {
  const id = typeof ref === "string" ? ref.trim() : "";
  if (!id) throw new McpToolError("'secret' is required: a Vault secret's name or id (list_secrets).");
  const found = await getVaultSecret(id);
  const r = found.ok ? found : await getVaultSecret(id.toLowerCase());
  if (!r.ok) throw new McpToolError(`No Vault secret '${id}'. Use list_secrets to see the names.`);
  return r.value;
}

async function agentName(id: unknown): Promise<{ id: string; name: string }> {
  const agentId = typeof id === "string" ? id.trim() : "";
  const a = agentId ? await prisma.agent.findUnique({ where: { id: agentId }, select: { id: true, name: true } }) : null;
  if (!a) throw new McpToolError(`No agent with id '${agentId}'. Use list_agents to see the ids.`);
  return a;
}

const vaultUnwrap = <T>(r: { ok: true; value: T } | { ok: false; message: string }): T => {
  if (!r.ok) throw new McpToolError(r.message);
  return r.value;
};

const grantAgentSecretTool: Tool = {
  name: "grant_agent_secret",
  title: "Grant a Vault secret to an agent",
  access: "write",
  annotations: { destructiveHint: false, idempotentHint: true },
  description:
    "Lets an agent's runs (its cycles and the tasks it owns) use a Vault secret: it's injected as an env var (envVar " +
    "overrides the secret's default; a login is offered to the browser tools instead). Takes effect from the next run. " +
    "Granting it again only updates the env var. Returns the secrets now granted to the agent, names only, never values. " +
    "Confirm with the user first. Refused when called from any agent's run.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Agent id (list_agents)." },
      secret: { type: "string", description: "The secret's name or id (list_secrets)." },
      envVar: { type: "string", description: "Optional env var to inject it as for this agent, e.g. STRIPE_API_KEY." },
    },
    required: ["id", "secret"],
    additionalProperties: false,
  },
  async handler(args, ctx) {
    await assertNotAgentRunPermissions(ctx, "grant_agent_secret", "grant or revoke Vault secrets");
    const agent = await agentName(args.id);
    const secret = await findSecret(args.secret);
    vaultUnwrap(await addVaultGrant(secret.id, { scope: "agent", agentId: agent.id, envVar: args.envVar }, vaultActorOf(ctx)));
    return { granted: true, secret: secret.name, agent, secrets: await agentSecretGrants(agent.id) };
  },
};

const revokeAgentSecretTool: Tool = {
  name: "revoke_agent_secret",
  title: "Revoke a Vault secret from an agent",
  access: "write",
  annotations: { destructiveHint: true, idempotentHint: true },
  description:
    "Removes an agent's grant to a Vault secret: from its next run, its runs no longer get it (a task granted the secret " +
    "directly keeps that grant). Refused when the agent has no grant for it. Returns the secrets still granted, names " +
    "only. Refused when called from any agent's run.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Agent id (list_agents)." },
      secret: { type: "string", description: "The secret's name or id (list_secrets, or get_agent's secrets)." },
    },
    required: ["id", "secret"],
    additionalProperties: false,
  },
  async handler(args, ctx) {
    await assertNotAgentRunPermissions(ctx, "revoke_agent_secret", "grant or revoke Vault secrets");
    const agent = await agentName(args.id);
    const secret = await findSecret(args.secret);
    const grant = secret.grants.find((g) => g.scope === "agent" && g.agentId === agent.id);
    if (!grant) throw new McpToolError(`${agent.name} has no grant for '${secret.name}'.`);
    vaultUnwrap(await removeVaultGrant(secret.id, grant.id, vaultActorOf(ctx)));
    return { revoked: true, secret: secret.name, agent, secrets: await agentSecretGrants(agent.id) };
  },
};

export const AGENT_TOOLS: Tool[] = [
  listAgentsTool,
  getAgentTool,
  createAgentTool,
  updateAgentTool,
  wakeAgentTool,
  giveAgentTaskTool,
  pauseAgentTool,
  resumeAgentTool,
  setAgentMetricTool,
  listAgentCyclesTool,
  deleteAgentTool,
  getAgentMemoryTool,
  updateAgentMemoryTool,
  proposeMemoryNoteTool,
  listAgentReviewsTool,
  reviewAgentNowTool,
  decideAgentSuggestionTool,
  listInstructionVersionsTool,
  restoreInstructionsTool,
  listMcpServersTool,
  listSecretsTool,
  grantAgentSecretTool,
  revokeAgentSecretTool,
];
