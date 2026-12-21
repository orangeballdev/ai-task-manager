// MCP tools for Agents — long-lived, goal-driven team members that own tasks (src/lib/agents.ts).
// Same service layer (src/lib/agents-store.ts) as /api/v1/agents* and the Agents page.
import { McpToolError, type McpToolDefinition } from "./protocol";
import { AGENT_STATUSES, AGENT_TRIGGERS, BUDGET_FIELDS, MAX_NEW_TASKS_PER_CYCLE_LIMIT, SETTABLE_AGENT_STATUSES } from "@/lib/agents";
import { CONNECTOR_TYPE_IDS } from "@/lib/connectors/registry";
import {
  createAgent,
  deleteAgent,
  getAgent,
  listAgents,
  listCycles,
  updateAgent,
  wakeAgent,
  type AgentServiceResult,
} from "@/lib/agents-store";

type Ctx = { createdByUserId?: string | null };
type Tool = McpToolDefinition<unknown>;

function unwrap<T>(result: AgentServiceResult<T>): T {
  if (!result.ok) throw new McpToolError(`${result.message}${result.code === "not_found" ? " Use list_agents to see the ids." : ""}`);
  return result.value;
}

const userOf = (ctx: unknown): string | null => ((ctx ?? {}) as Ctx).createdByUserId ?? null;

/** The editable fields, shared by create_agent and update_agent. */
const AGENT_FIELDS = {
  name: { type: "string", description: "Short name, e.g. \"Docs keeper\"." },
  goal: { type: "string", description: "What the agent works toward — long-lived, e.g. \"Every public API endpoint is documented\"." },
  successMetric: { type: "string", description: "How success is measured, in words." },
  metricTarget: { type: ["number", "null"], description: "Optional numeric target for the metric." },
  metricCurrent: { type: ["number", "null"], description: "Latest measured value (cycles update it too)." },
  instructions: { type: "string", description: "Role and standing instructions for every cycle." },
  repos: {
    type: ["array", "null"],
    items: { anyOf: [{ type: "string" }, { type: "object", properties: { url: { type: "string" }, alias: { type: "string" } }, required: ["url"] }] },
    description: "Repositories it may work in (URLs or { url, alias }). Cycles read them; its tasks run in them.",
  },
  connectors: { type: ["array", "null"], items: { type: "string", enum: [...CONNECTOR_TYPE_IDS] }, description: "Connectors its runs may use." },
  teamId: { type: ["string", "null"], description: "Team pipeline the tasks it creates run through (list_teams); null = a single agent." },
  schedule: { type: ["string", "null"], description: "Cron expression for scheduled wakes, e.g. \"0 9 * * 1-5\"; null = triggers / wake_agent only." },
  triggers: { type: ["array", "null"], items: { type: "string", enum: [...AGENT_TRIGGERS] }, description: "Events that wake it: one of its tasks finished or failed, or one of its proposals was decided." },
  budgets: {
    type: ["object", "null"],
    properties: Object.fromEntries(Object.keys(BUDGET_FIELDS).map((k) => [k, { type: ["number", "null"] }])),
    additionalProperties: false,
    description:
      "Hard limits (null = none): perCycleUsd/perCycleTokens cap one wake's triage + planning run; perWeekUsd/perWeekTokens a " +
      "rolling 7 days; perGoalUsd/perGoalTokens all-time. Spend counts every task the agent owns. When one is reached the agent " +
      "stops, its queued tasks are parked and its status becomes blocked. On update, only the keys given change; null clears all.",
  },
  maxNewTasksPerCycle: { type: "number", minimum: 1, maximum: MAX_NEW_TASKS_PER_CYCLE_LIMIT, description: "Tasks + proposals one cycle may create (default 3)." },
  triageEnabled: { type: "boolean", description: "Cheap triage call on the fast model first; the strong-tier planning run only starts when it finds work (default true)." },
  memory: { type: "string", description: "The agent's notes between cycles (each planning run may rewrite them)." },
} as const;

const listAgentsTool: Tool = {
  name: "list_agents",
  title: "List agents",
  access: "read",
  annotations: { readOnlyHint: true },
  description:
    "Agents are long-lived, goal-driven team members that own tasks. Each wake (cron schedule, an event trigger or wake_agent) is " +
    "ONE short cycle: a cheap triage call on the fast model, then — only if there's work — a read-only planning run on the strong " +
    "tier that creates up to maxNewTasksPerCycle tasks (owned by the agent) or proposals (in the Suggested inbox). Returns every " +
    "agent with its status, budgets, spend this week and toward the goal, open task count, next scheduled wake and last cycle.",
  inputSchema: {
    type: "object",
    properties: { status: { type: "string", enum: [...AGENT_STATUSES], description: "Only agents in this status." } },
    additionalProperties: false,
  },
  async handler(args) {
    return { agents: unwrap(await listAgents(args as Record<string, unknown>)) };
  },
};

const getAgentTool: Tool = {
  name: "get_agent",
  title: "Get an agent and its recent cycles",
  access: "read",
  annotations: { readOnlyHint: true },
  description:
    "One agent in full (goal, metric, instructions, memory, budgets, spend) with its open tasks and last 5 cycles. With " +
    "cycles: true, returns its cycle history instead — each with the trigger, the inputs summary it was given, the triage verdict, " +
    "the actions it took (tasks/proposals created, memory/metric updates) and its cost.",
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
    return unwrap(await getAgent(args.id));
  },
};

const createAgentTool: Tool = {
  name: "create_agent",
  title: "Create an agent",
  access: "write",
  annotations: { destructiveHint: false, idempotentHint: false },
  description:
    "Creates a goal-driven agent. name and goal are required. Give it a schedule (cron) and/or triggers so it wakes on its " +
    "own, or wake it with wake_agent. Set budgets — they're enforced hard. The tasks it creates use its repos, connectors and team.",
  inputSchema: { type: "object", properties: { ...AGENT_FIELDS }, required: ["name", "goal"], additionalProperties: false },
  async handler(args, ctx) {
    return { created: true, agent: unwrap(await createAgent(args, userOf(ctx))) };
  },
};

const updateAgentTool: Tool = {
  name: "update_agent",
  title: "Update an agent",
  access: "write",
  annotations: { destructiveHint: false, idempotentHint: true },
  description:
    `Changes any of an agent's fields (only those given). status: ${SETTABLE_AGENT_STATUSES.join(" | ")} — paused stops ` +
    "scheduled and triggered wakes (wake_agent still works); set active to resume a blocked agent after raising its budget.",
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
  async handler(args) {
    const { id, ...body } = args;
    return { updated: true, agent: unwrap(await updateAgent(id, body)) };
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
    "blocked). Follow it with get_agent (cycles: true) to see what it did.",
  inputSchema: { type: "object", properties: { id: { type: "string", description: "Agent id." } }, required: ["id"], additionalProperties: false },
  async handler(args) {
    return { woken: true, cycle: unwrap(await wakeAgent(args.id, { trigger: "manual" })) };
  },
};

const deleteAgentTool: Tool = {
  name: "delete_agent",
  title: "Delete an agent",
  access: "write",
  annotations: { destructiveHint: true, idempotentHint: true },
  description: "Deletes an agent and its cycle history. The tasks and proposals it created are kept (no longer owned by an agent).",
  inputSchema: { type: "object", properties: { id: { type: "string", description: "Agent id." } }, required: ["id"], additionalProperties: false },
  async handler(args) {
    return unwrap(await deleteAgent(args.id));
  },
};

export const AGENT_TOOLS: Tool[] = [listAgentsTool, getAgentTool, createAgentTool, updateAgentTool, wakeAgentTool, deleteAgentTool];
