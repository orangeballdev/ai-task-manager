/**
 * Agents — the DB side, the service layer shared by /api/v1/agents*, the in-app /api/agents*
 * routes and the MCP agent tools (src/lib/mcp/agent-tools.ts), and the worker's cycle runner.
 * Pure rules live in src/lib/agents.ts.
 *
 * A cycle never loops. Its steps, each one claimed atomically on AgentCycle.status so several
 * workers can't double-run it:
 *
 *   queued      ← wakeAgent() (manual "wake now", a due cron schedule or an event trigger)
 *   triaging    ← the worker: budget check, compact summary, optional triage call on the fast model
 *   idle        ← triage said there's nothing to do (the cycle ends here, cheaply)
 *   planning    ← one read-only Task (label agent-cycle, agentId set) on the strong tier
 *   processing  ← its task ended: read `.agent-actions.json`, create tasks / proposals
 *   completed | blocked | failed
 *
 * The planning run is an ordinary outputType "result"
 * Task created through createTaskFromInput(), so the provider, budget enforcement, logs and stats
 * all come for free; tasks it asks for are created through createTaskFromInput() too (same shape
 * and parser as agent-created subtasks), with the agent's team, connectors and repos.
 *
 * Budgets are hard: before every wake, after every cycle and on every tick the agent's spend
 * (tokens of its tasks — cycle runs included — plus triage calls) is checked; once a limit is reached
 * the agent is set "blocked" and its queued, not-yet-started tasks are parked (isEnabled false).
 * Every run it starts is also capped (tokenBudget) by the remaining headroom. Cost is shown, never limited.
 * Self-reviews (agent-self-review-store.ts) count toward the same budgets.
 */
import { budgetTokensOf } from "./token-budget";
import { context } from "@opentelemetry/api";
import fs from "fs";
import path from "path";
import { prisma } from "./db";
import { normalizeScope } from "./git-urls";
import { serializeTaskPlan } from "./task-suggestions";
import { getWorkspacePath } from "./workspace";
import { createTaskFromInput } from "./task-actions";
import { cronExpressionError, nextCronAfter } from "./cron-schedule";
import { loadInboxItems } from "./inbox-store";
import { isInInbox, NOTHING_WAITING, openItemsByAgent, waitingByAgent, type AgentWaiting, type InboxItem } from "./inbox";
import { activeConnectors, getConnectorType } from "./connectors/registry";
import { MAX_CATALOG_REPOS, MAX_PLANNING_REPOS, buildRepoCatalog, matchRepos, mentionedRepos, resolveActionRepos, type CatalogRepo } from "./agent-repos";
import { getSavedRepos } from "./repos";
import { toMcpServerSummary, type McpServerRow, type McpServerSummary } from "./mcp-servers";
import { listRecentRepositories } from "./repo-service";
import { cycleContext, recordAgentCycle } from "./agent-telemetry-runtime";
import { applyCycleMemory, loadMemoryBlock, memorySummaryFor } from "./agent-memory-store";
import { blockedUpdateText, failedUpdateText, failureKey, sameUpdate } from "./agent-updates";
import { feedbackByTask, recordInstructionVersion, refreshStaleSuggestions, selfReviewTick, type ReviewCall } from "./agent-self-review-store";
import { daysPerCycleFor } from "./agent-memory-store";
import { openRunFlagForTask } from "./run-flags-store";
import { allPrsMerged } from "./agent-self-review";
import {
  ACTIONS_FILE,
  AGENT_TASK_LABEL,
  CYCLE_TASK_LABEL,
  IN_FLIGHT_CYCLE_STATUSES,
  TRIAGE_SYSTEM_PROMPT,
  WEEK_MS,
  ZERO_SPEND,
  addSpend,
  agentShellRowFrom,
  deriveAgentStatus,
  type AgentLiveStatus,
  type AgentShellRow,
  budgetBlockReason,
  budgetsOf,
  buildAgentTaskContext,
  buildAssignedTaskContext,
  buildCycleDescription,
  buildCycleSummary,
  capBudget,
  isAgentStatus,
  isOwnRunOf,
  isScheduleDue,
  nextScheduledWake,
  parseAgentActions,
  parseAgentInput,
  parseAgentTaskInput,
  parseMcpServerSelection,
  resolveMcpServerSelection,
  parseStoredRepos,
  parseStoredStringList,
  parseStoredTriggers,
  parseTriageReply,
  pickEventTrigger,
  remainingBudget,
  serializeAgent,
  serializeCycle,
  taskEventKind,
  tokensOf,
  type AgentEvent,
  type AgentRunCaller,
  type CycleAction,
  type CycleTrigger,
  type PublicAgent,
  type PublicCycle,
  type Spend,
  type SummaryTask,
} from "./agents";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any;

export type AgentServiceResult<T> =
  | { ok: true; value: T }
  | { ok: false; status: number; code: string; message: string };

function fail(status: number, code: string, message: string): AgentServiceResult<never> {
  return { ok: false, status, code, message };
}

const ACTIVE_TASK_STATUSES = ["pending", "running", "paused", "throttled", "awaiting_approval"];
const FINISHED_TASK_STATUSES = new Set(["completed", "no_changes", "failed", "killed", "timedout"]);
const OUTCOME_LOOKBACK_MS = 14 * 86_400_000;
/** A cycle left triaging/processing this long was interrupted (worker restart) and is failed. */
const STALE_CYCLE_MS = 15 * 60_000;

/** The triage call; injectable for tests. Returns null when no model is usable. */
export type TriageCall = (summary: string) => Promise<{ text: string; model: string; inputTokens: number; outputTokens: number; cost: number | null } | null>;

export interface CycleDeps {
  triage?: TriageCall;
  /** The weekly self-review's model call (agent-self-review-store.ts); injectable for tests. */
  review?: ReviewCall;
  readActions?: (taskId: string) => string | null;
}

async function defaultTriage(summary: string): ReturnType<TriageCall> {
  // Lazy import: the model clients are only needed in the worker.
  const { callFastModel } = await import("./repo-memory-runtime");
  const r = await callFastModel(summary, null, false, { system: TRIAGE_SYSTEM_PROMPT, feature: "agent_triage", maxOutputTokens: 300 });
  if (!r) return null;
  const u = r.usage as { inputTokens?: number; outputTokens?: number; cacheCreationTokens?: number };
  return { text: r.text, model: r.model, inputTokens: (u.inputTokens ?? 0) + (u.cacheCreationTokens ?? 0), outputTokens: u.outputTokens ?? 0, cost: r.cost };
}

/**
 * The default connection's model for a tier (its saved tier mapping, else the built-in one for a
 * stock connection — the same rule team stages use). Null = leave the connection's default model.
 */
/** Whether the global Smart Provider Picker is on (Settings → AI) — the same setting getProvider() reads. */
async function smartProviderEnabled(db: Db): Promise<boolean> {
  return (await db.setting.findUnique({ where: { key: "smart_provider_picker" } }))?.value === "true";
}

export function readActionsFile(taskId: string): string | null {
  try {
    return fs.readFileSync(path.join(getWorkspacePath(taskId), ACTIONS_FILE), "utf8");
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------
// Spend
// ---------------------------------------------------------------------------------------

/**
 * What the agent has spent: every task it owns (cycle runs and the tasks they created) plus its
 * triage calls — over the last 7 days and all time.
 */
export async function agentSpend(agentId: string, now: Date = new Date(), db: Db = prisma): Promise<{ week: Spend; goal: Spend }> {
  const since = new Date(now.getTime() - WEEK_MS);
  const sumTasks = async (where: Record<string, unknown>): Promise<Spend> => {
    const a = await db.task.aggregate({
      where: { agentId, ...where },
      _sum: { estimatedCost: true, inputTokens: true, outputTokens: true, cacheReadTokens: true, cacheCreationTokens: true },
    });
    return { usd: a._sum.estimatedCost ?? 0, tokens: budgetTokensOf(a._sum) };
  };
  // Tasks deleted since: their usage still counts (agent-history.ts).
  const sumDeleted = async (where: Record<string, unknown>): Promise<Spend> => {
    const a = await db.agentTaskRecord.aggregate({ where: { agentId, ...where }, _sum: { estimatedCost: true, inputTokens: true, outputTokens: true, cacheCreationTokens: true } });
    return { usd: a._sum.estimatedCost ?? 0, tokens: budgetTokensOf(a._sum) };
  };
  const sumTriage = async (where: Record<string, unknown>): Promise<Spend> => {
    const a = await db.agentCycle.aggregate({ where: { agentId, ...where }, _sum: { triageCost: true, triageInputTokens: true, triageOutputTokens: true } });
    return { usd: a._sum.triageCost ?? 0, tokens: (a._sum.triageInputTokens ?? 0) + (a._sum.triageOutputTokens ?? 0) };
  };
  // Weekly self-reviews (src/lib/agent-self-review-store.ts) are agent work too.
  const sumReviews = async (where: Record<string, unknown>): Promise<Spend> => {
    const a = await db.agentReview.aggregate({ where: { agentId, ...where }, _sum: { cost: true, inputTokens: true, outputTokens: true } });
    return { usd: a._sum.cost ?? 0, tokens: (a._sum.inputTokens ?? 0) + (a._sum.outputTokens ?? 0) };
  };
  // Proposals rewritten on the user's request (src/lib/proposal-revision-store.ts).
  const sumRevisions = async (where: Record<string, unknown>): Promise<Spend> => {
    const a = await db.proposalRevision.aggregate({ where: { agentId, ...where }, _sum: { cost: true, inputTokens: true, outputTokens: true } });
    return { usd: a._sum.cost ?? 0, tokens: (a._sum.inputTokens ?? 0) + (a._sum.outputTokens ?? 0) };
  };
  const [wt, wc, wr, gt, gc, gr, wd, gd, wp, gp, expired] = await Promise.all([
    sumTasks({ createdAt: { gte: since } }),
    sumTriage({ createdAt: { gte: since } }),
    sumReviews({ createdAt: { gte: since } }),
    sumTasks({}),
    sumTriage({}),
    sumReviews({}),
    sumDeleted({ taskCreatedAt: { gte: since } }),
    sumDeleted({}),
    sumRevisions({ createdAt: { gte: since } }),
    sumRevisions({}),
    db.agent.findUnique({ where: { id: agentId }, select: { expiredTaskTokens: true, expiredTaskCost: true } }),
  ]);
  const old: Spend = { usd: expired?.expiredTaskCost ?? 0, tokens: expired?.expiredTaskTokens ?? 0 };
  return { week: [wt, wc, wr, wd, wp].reduce(addSpend), goal: [gt, gc, gr, gd, gp, old].reduce(addSpend) };
}

/** Writes a cycle's final state and reports it to telemetry. Every path that ends a cycle goes through here. */
async function endCycle(id: string, data: Record<string, unknown>, db: Db): Promise<PublicCycle> {
  let row = await db.agentCycle.update({ where: { id }, data, include: { agent: { select: { name: true } } } });
  // The outcome is already saved: an update that can't be written never undoes it.
  const update = await inboxUpdateFor(row, db).catch((err) => { console.error("Agent update not saved:", err); return null; });
  if (update) row = await db.agentCycle.update({ where: { id }, data: update, include: { agent: { select: { name: true } } } });
  recordAgentCycle(row, row.agent.name);
  return serializeCycle(row);
}

/**
 * What an ended cycle's Inbox update becomes, on top of the agent's own (finalizeCycle() sets that
 * one). A failed cycle gets one from its error, once per ongoing problem: not when the same thing
 * already failed since the last completed cycle, nor when the planning run has an open flag in the
 * Inbox. A blocked agent's was written when it became blocked (blockAgent()). A completed cycle
 * takes down the problems before it: they're over. null = nothing to change.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function inboxUpdateFor(row: any, db: Db): Promise<Record<string, unknown> | null> {
  if (row.status === "completed") {
    await db.agentCycle.updateMany({
      where: { agentId: row.agentId, id: { not: row.id }, updateKind: { in: ["failed", "blocked"] }, updateDismissedAt: null },
      data: { updateDismissedAt: row.finishedAt ?? new Date() },
    });
  }
  // Blocked while it ran, but it ended some other way (the budget was raised meanwhile).
  if (row.updateKind === "blocked" && (row.status === "completed" || row.status === "idle")) return { update: null, updateKind: null };
  if (row.status !== "failed" || row.update) return null;

  const updateKey = failureKey(row.error);
  const lastGood: { finishedAt: Date } | null = await db.agentCycle.findFirst({
    where: { agentId: row.agentId, status: "completed", finishedAt: { not: null } }, orderBy: { finishedAt: "desc" }, select: { finishedAt: true },
  });
  const [known, flagged] = await Promise.all([
    db.agentCycle.findFirst({ where: { agentId: row.agentId, id: { not: row.id }, updateKey, ...(lastGood ? { finishedAt: { gt: lastGood.finishedAt } } : {}) }, select: { id: true } }),
    row.taskId ? openRunFlagForTask(db, row.taskId) : null,
  ]);
  return known || flagged ? { updateKey } : { updateKey, update: failedUpdateText(row.error), updateKind: "failed" };
}

/** Ends every cycle matching `where`, each claimed on its status so it's reported once. */
async function endCyclesWhere(where: Record<string, unknown>, data: Record<string, unknown>, db: Db): Promise<void> {
  const rows: { id: string; status: string }[] = await db.agentCycle.findMany({ where, select: { id: true, status: true } });
  for (const { id, status } of rows) {
    const claim = await db.agentCycle.updateMany({ where: { id, status }, data });
    if (claim.count === 1) await endCycle(id, {}, db);
  }
}

/**
 * Stop the agent: status blocked with the reason, and park its queued tasks that haven't started
 * (running ones are already capped by their own budget). Logged on each parked task. Becoming
 * blocked puts one update in the Inbox, carried by the cycle in flight, or by one recorded for it
 * (`wake`: what woke the agent; without it, a budget that ran out between wakes).
 */
export async function blockAgent(agentId: string, reason: string, db: Db = prisma, wake: { trigger: CycleTrigger; detail: string | null; now: Date } = { trigger: "budget", detail: null, now: new Date() }): Promise<number> {
  const became = await db.agent.updateMany({ where: { id: agentId, status: { not: "blocked" } }, data: { status: "blocked", statusReason: reason } });
  if (became.count === 1) {
    const update = { update: blockedUpdateText(reason), updateKind: "blocked" };
    const cycle = await inFlightCycle(agentId, db);
    if (cycle) await db.agentCycle.update({ where: { id: cycle.id }, data: update });
    else await recordBlockedCycle(agentId, reason, wake, db, update);
  } else await db.agent.update({ where: { id: agentId }, data: { statusReason: reason } });
  const queued: { id: string }[] = await db.task.findMany({ where: { agentId, status: "pending", isEnabled: true, isRecurringTemplate: false }, select: { id: true } });
  if (queued.length === 0) return 0;
  const ids = queued.map((t) => t.id);
  await db.task.updateMany({ where: { id: { in: ids }, status: "pending" }, data: { isEnabled: false, startImmediatelyAt: null } });
  // A planning run parked before it started ends its cycle (it would otherwise wait forever).
  await endCyclesWhere({ agentId, status: "planning", taskId: { in: ids } }, { status: "blocked", error: reason, finishedAt: new Date() }, db);
  for (const t of queued) {
    await db.taskLog.create({ data: { taskId: t.id, level: "system", content: `Parked: the owning agent is blocked: ${reason} Raise the agent's budget and set it active, then start this task.` } }).catch(() => {});
  }
  return queued.length;
}

/** A cycle that never ran because a budget is used up, so the refusal shows in the history. */
async function recordBlockedCycle(agentId: string, reason: string, wake: { trigger: CycleTrigger; detail: string | null; now: Date }, db: Db, update: Record<string, unknown> = {}): Promise<void> {
  const row = await db.agentCycle.create({
    data: { agentId, trigger: wake.trigger, triggerDetail: wake.detail, status: "blocked", error: reason, finishedAt: wake.now, createdAt: wake.now, ...update },
    include: { agent: { select: { name: true } } },
  });
  recordAgentCycle(row, row.agent.name);
}

// ---------------------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------------------

async function inFlightCycle(agentId: string, db: Db) {
  return db.agentCycle.findFirst({ where: { agentId, status: { in: [...IN_FLIGHT_CYCLE_STATUSES] } }, orderBy: { createdAt: "desc" } });
}

async function cycleTaskIds(agentId: string, db: Db): Promise<string[]> {
  const rows: { taskId: string | null }[] = await db.agentCycle.findMany({ where: { agentId, taskId: { not: null } }, select: { taskId: true } });
  return rows.map((r) => r.taskId!).filter(Boolean);
}

export interface AgentDetails extends PublicAgent {
  team: { id: string; name: string } | null;
  /** Counts for the agent card; the notes themselves come from getAgentMemory(). */
  memory: { pinned: number; notes: number; pending: number; learnedTokens: number; capTokens: number };
  spend: { week: Spend; goal: Spend };
  openTaskCount: number;
  nextWakeAt: string | null;
  lastCycle: PublicCycle | null;
  /** Working / Idle / Needs you / Blocked (deriveAgentStatus) — the coloured dot on cards and headers. */
  liveStatus: AgentLiveStatus;
  /** Its open items in the Inbox (list_inbox with its id). Its proposals and memory notes aren't there. */
  inboxCount: number;
  /** Everything it needs a decision on, each item once, by where it's shown. */
  waiting: AgentWaiting;
  /** Its finished tasks waiting in In Review. They aren't in the Inbox and don't make it "Needs you". */
  reviewCount: number;
  /** The MCP servers attached to it (credential-free; mcpServerIds without the deleted ones). */
  mcpServers: AgentMcpServer[];
  /** Vault secrets granted to it — names and env vars only, never values. */
  secrets: AgentSecretGrant[];
}

export type AgentMcpServer = Pick<McpServerSummary, "id" | "name" | "transport" | "url" | "enabled" | "authStatus">;
export interface AgentSecretGrant {
  grantId: string;
  name: string;
  kind: string;
  /** The env var it's injected as for this agent's runs (the grant's override, else the secret's). */
  envVar: string | null;
  requireApproval: boolean;
}

/** The attached servers, in the stored order, skipping ids whose server was deleted. */
async function attachedMcpServers(ids: string[], db: Db): Promise<AgentMcpServer[]> {
  if (ids.length === 0) return [];
  const rows: McpServerRow[] = await db.mcpServer.findMany({ where: { id: { in: ids } } });
  const now = new Date();
  return ids.flatMap((id) => {
    const row = rows.find((r) => r.id === id);
    if (!row) return [];
    const { name, transport, url, enabled, authStatus } = toMcpServerSummary(row, now);
    return [{ id, name, transport, url, enabled, authStatus }];
  });
}

/** Secrets granted to the agent (agent-scope Vault grants), by name. */
export async function agentSecretGrants(agentId: string, db: Db = prisma): Promise<AgentSecretGrant[]> {
  const rows: { id: string; envVar: string | null; secret: { name: string; kind: string; envVar: string | null; requireApproval: boolean } }[] =
    await db.vaultGrant.findMany({
      where: { agentId, scope: "agent" },
      include: { secret: { select: { name: true, kind: true, envVar: true, requireApproval: true } } },
      orderBy: { createdAt: "asc" },
    });
  return rows
    .map((g) => ({ grantId: g.id, name: g.secret.name, kind: g.secret.kind, envVar: g.envVar ?? g.secret.envVar ?? null, requireApproval: g.secret.requireApproval }))
    .sort((x, y) => x.name.localeCompare(y.name));
}

/** What the derived status needs beyond the agent row: what waits on the user per agent, and connected connectors. */
export interface AgentLiveContext {
  /** Items waiting on the user's decision, per agent: in the Inbox or on the agent's page. */
  waiting: Map<string, AgentWaiting>;
  /** The ones in the Inbox. */
  inbox: Map<string, number>;
  /** Finished tasks to review, per agent. */
  reviews: Map<string, number>;
  connected: { type: string; ownerUserId: string | null }[];
}

/** `items`, when the caller has them loaded, must include the agents' own (loadInboxItems `agentItems`). */
export async function loadAgentLiveContext(db: Db = prisma, items?: InboxItem[]): Promise<AgentLiveContext> {
  const [open, connected] = await Promise.all([
    items ? Promise.resolve(items) : loadInboxItems(db, null, { reviews: true, agentItems: true }).catch(() => [] as InboxItem[]),
    db.connector.findMany({ where: { status: "connected" }, select: { type: true, ownerUserId: true } }).catch(() => []),
  ]);
  return {
    waiting: waitingByAgent(open),
    inbox: openItemsByAgent(open.filter(isInInbox), "waiting"),
    reviews: openItemsByAgent(open, "review"),
    connected,
  };
}

/** Names of the connectors an agent uses that its owner hasn't got connected. */
export function missingConnectorsFor(a: { connectors?: string | null; createdByUserId?: string | null }, ctx: AgentLiveContext): string[] {
  const owner = a.createdByUserId ?? null;
  return activeConnectors(a.connectors)
    .filter((type) => !ctx.connected.some((c) => c.type === type && (c.ownerUserId ?? null) === owner))
    .map((type) => getConnectorType(type)?.name ?? type);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function liveStatusOf(a: any, ctx: AgentLiveContext, inFlight: boolean, next: Date | null, now: Date, db: Db): Promise<AgentLiveStatus> {
  const [running, lastEnded] = await Promise.all([
    db.task.count({ where: { agentId: a.id, status: { in: ["running", "installing_tools"] } } }),
    db.agentCycle.findFirst({ where: { agentId: a.id, status: { in: ["completed", "idle", "failed", "blocked"] } }, orderBy: { createdAt: "desc" }, select: { status: true, error: true } }),
  ]);
  return deriveAgentStatus({
    status: a.status,
    statusReason: a.statusReason,
    working: inFlight || running > 0,
    waitingItems: ctx.waiting.get(a.id)?.total ?? 0,
    nextWakeAt: next,
    lastCycleStatus: lastEnded?.status ?? null,
    lastCycleError: lastEnded?.error ?? null,
    missingConnectors: missingConnectorsFor(a, ctx),
  }, now);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function details(a: any, now: Date, db: Db, live?: AgentLiveContext): Promise<AgentDetails> {
  const [spend, openTaskCount, last, inFlight, team, memory, mcpServers, secrets] = await Promise.all([
    agentSpend(a.id, now, db),
    db.task.count({ where: { agentId: a.id, status: { in: ACTIVE_TASK_STATUSES }, isRecurringTemplate: false } }),
    db.agentCycle.findFirst({ where: { agentId: a.id }, orderBy: { createdAt: "desc" } }),
    inFlightCycle(a.id, db),
    a.teamId ? db.team.findUnique({ where: { id: a.teamId }, select: { id: true, name: true } }) : null,
    memorySummaryFor(a, db),
    attachedMcpServers(parseStoredStringList(a.mcpServers), db),
    agentSecretGrants(a.id, db),
  ]);
  const next = nextScheduledWake({ status: a.status, schedule: a.schedule, createdAt: a.createdAt, lastWokeAt: a.lastWokeAt, inFlight: !!inFlight }, now, nextCronAfter);
  const ctx = live ?? (await loadAgentLiveContext(db));
  const liveStatus = await liveStatusOf(a, ctx, !!inFlight, next, now, db);
  return {
    ...serializeAgent(a),
    liveStatus,
    inboxCount: ctx.inbox.get(a.id) ?? 0,
    waiting: ctx.waiting.get(a.id) ?? NOTHING_WAITING,
    reviewCount: ctx.reviews.get(a.id) ?? 0,
    team: team ?? null,
    memory,
    spend,
    openTaskCount,
    nextWakeAt: next ? next.toISOString() : null,
    lastCycle: last ? serializeCycle(last, { includeInput: false }) : null,
    mcpServers,
    secrets,
  };
}

export async function listAgents(input: { status?: unknown } = {}, db: Db = prisma): Promise<AgentServiceResult<AgentDetails[]>> {
  const where: Record<string, unknown> = {};
  if (input.status !== undefined && input.status !== null && input.status !== "") {
    if (!isAgentStatus(input.status)) return fail(400, "invalid_request", "'status' must be one of: active, paused, blocked, completed.");
    where.status = input.status;
  }
  const rows = await db.agent.findMany({ where, orderBy: { createdAt: "asc" } });
  const now = new Date();
  const live = rows.length ? await loadAgentLiveContext(db) : undefined;
  const out: AgentDetails[] = [];
  for (const r of rows) out.push(await details(r, now, db, live));
  return { ok: true, value: out };
}

async function loadAgent(id: unknown, db: Db) {
  if (typeof id !== "string" || !id.trim()) return fail(400, "invalid_request", "'id' is required.");
  const row = await db.agent.findUnique({ where: { id: id.trim() } });
  if (!row) return fail(404, "not_found", `No agent with id '${id}'.`);
  return { ok: true as const, value: row };
}

export async function getAgent(
  id: unknown,
  db: Db = prisma,
): Promise<AgentServiceResult<AgentDetails & { recentCycles: PublicCycle[]; openTasks: { id: string; title: string; status: string; reviewStatus: string | null }[] }>> {
  const loaded = await loadAgent(id, db);
  if (!loaded.ok) return loaded;
  const a = loaded.value;
  const [d, cycles, open] = await Promise.all([
    details(a, new Date(), db),
    db.agentCycle.findMany({ where: { agentId: a.id }, orderBy: { createdAt: "desc" }, take: 5 }),
    db.task.findMany({
      where: { agentId: a.id, isRecurringTemplate: false, OR: [{ status: { in: ACTIVE_TASK_STATUSES } }, { reviewStatus: "in_review" }] },
      select: { id: true, title: true, status: true, reviewStatus: true },
      orderBy: { createdAt: "desc" },
      take: 50,
    }),
  ]);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { ok: true, value: { ...d, recentCycles: cycles.map((c: any) => serializeCycle(c, { includeInput: false })), openTasks: open } };
}

export async function listCycles(agentId: unknown, input: { limit?: unknown; include?: unknown } = {}, db: Db = prisma): Promise<AgentServiceResult<PublicCycle[]>> {
  const loaded = await loadAgent(agentId, db);
  if (!loaded.ok) return loaded;
  const limit = input.limit === undefined || input.limit === null || input.limit === "" ? 20 : Number(input.limit);
  if (!Number.isFinite(limit) || limit < 1) return fail(400, "invalid_request", "'limit' must be a positive number.");
  const rows = await db.agentCycle.findMany({ where: { agentId: loaded.value.id }, orderBy: { createdAt: "desc" }, take: Math.min(100, Math.floor(limit)) });
  // An older cycle someone followed a link to (an Inbox update's) comes along after the newest ones.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if (typeof input.include === "string" && input.include && !rows.some((c: any) => c.id === input.include)) {
    const linked = await db.agentCycle.findFirst({ where: { id: input.include, agentId: loaded.value.id } });
    if (linked) rows.push(linked);
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { ok: true, value: rows.map((c: any) => serializeCycle(c)) };
}

// ---------------------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------------------

async function checkTeam(teamId: string | null | undefined, db: Db): Promise<AgentServiceResult<null> | null> {
  if (!teamId) return null;
  const team = await db.team.findUnique({ where: { id: teamId }, select: { id: true } });
  return team ? null : fail(404, "not_found", `No team found with id '${teamId}'.`);
}

/** The repositories an agent without its own list chooses from: saved, then recently used. */
async function loadRepoCatalog(): Promise<CatalogRepo[]> {
  const saved = await getSavedRepos();
  return buildRepoCatalog(saved, await listRecentRepositories({ savedUrls: saved.map((r) => r.url) }));
}

/** Replaces repository names in a create/update body with the saved or recent repo they mean. */
async function resolveRepoNames(body: unknown): Promise<AgentServiceResult<unknown>> {
  const list = (body as { repos?: unknown } | null)?.repos;
  // Anything with a scheme, an scp-style host or a leading slash is already a location.
  const isName = (r: unknown): r is string => typeof r === "string" && !!r.trim() && !r.includes(":") && !r.trim().startsWith("/");
  // A bare word is a name in { url } too, so branch settings can be given without looking up the URL.
  const nameOf = (r: unknown): string | null => {
    const url = r && typeof r === "object" ? (r as { url?: unknown }).url : r;
    return isName(url) && (typeof r === "string" || !url.includes("/")) ? url : null;
  };
  if (!Array.isArray(list) || !list.some(nameOf)) return { ok: true, value: body };
  const catalog = await loadRepoCatalog();
  const { unknown } = matchRepos(list.map(nameOf).filter((n) => n !== null), catalog);
  if (unknown.length) {
    return fail(400, "invalid_request", `Unknown repositories: ${unknown.join(", ")}. Use the name of a saved or recently used repository, or a Git URL, or leave repos empty and the agent picks them from its goal.`);
  }
  return { ok: true, value: { ...(body as object), repos: list.map((r) => {
    const name = nameOf(r);
    if (!name) return r;
    const { url, alias } = matchRepos([name], catalog).repos[0];
    return typeof r === "string" ? { url, alias } : { ...r, url, alias: r.alias ?? alias };
  }) } };
}

/**
 * Replaces `mcpServers` in a create/update body — ids or names, or { add, remove } — with the
 * resulting list of server ids. Refused (400) when a server named doesn't exist.
 */
async function resolveMcpServerRefs(body: unknown, current: string[], db: Db): Promise<AgentServiceResult<unknown>> {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: true, value: body };
  const b = body as Record<string, unknown>;
  if (b.mcpServers === undefined) return { ok: true, value: body };
  const selection = parseMcpServerSelection(b.mcpServers, "mcpServers");
  if (!selection.ok) return fail(400, "invalid_request", selection.message);
  const servers: { id: string; name: string }[] = await db.mcpServer.findMany({ select: { id: true, name: true }, orderBy: { name: "asc" } });
  const ids = resolveMcpServerSelection(selection.value, current, servers, "mcpServers");
  if (!ids.ok) return fail(400, "invalid_request", ids.message);
  return { ok: true, value: { ...b, mcpServers: ids.value } };
}

export async function createAgent(body: unknown, createdByUserId: string | null = null, db: Db = prisma, actor: string | null = createdByUserId): Promise<AgentServiceResult<AgentDetails>> {
  const servers = await resolveMcpServerRefs(body, [], db);
  if (!servers.ok) return servers;
  const named = await resolveRepoNames(servers.value);
  if (!named.ok) return named;
  const parsed = parseAgentInput(named.value, "create", { cronError: cronExpressionError });
  if (!parsed.ok) return fail(400, "invalid_request", parsed.message);
  const teamErr = await checkTeam(parsed.value.teamId, db);
  if (teamErr) return teamErr as AgentServiceResult<never>;
  const row = await db.agent.create({ data: { ...parsed.value, createdByUserId } });
  await recordInstructionVersion(row.id, row.instructions ?? "", "created", actor, {}, db);
  return { ok: true, value: await details(row, new Date(), db) };
}

/**
 * Update an agent's settings. A changed `instructions` text is recorded as a new version
 * (`actor` = who made it) and makes pending self-review suggestions made against the old text stale.
 */
export async function updateAgent(id: unknown, body: unknown, db: Db = prisma, actor: string | null = null): Promise<AgentServiceResult<AgentDetails>> {
  const loaded = await loadAgent(id, db);
  if (!loaded.ok) return loaded;
  const servers = await resolveMcpServerRefs(body, parseStoredStringList(loaded.value.mcpServers), db);
  if (!servers.ok) return servers;
  const named = await resolveRepoNames(servers.value);
  if (!named.ok) return named;
  const parsed = parseAgentInput(named.value, "update", {
    cronError: cronExpressionError,
    daysPerCycle: daysPerCycleFor(loaded.value.schedule),
    currentRepos: parseStoredRepos(loaded.value.repos),
  });
  if (!parsed.ok) return fail(400, "invalid_request", parsed.message);
  if (Object.keys(parsed.value).length === 0) return fail(400, "invalid_request", "Nothing to update.");
  const teamErr = await checkTeam(parsed.value.teamId, db);
  if (teamErr) return teamErr as AgentServiceResult<never>;
  // The memory cap is hard: it can't be lowered below what the learned notes use.
  if (parsed.value.memoryCapTokens !== undefined) {
    const used = (await memorySummaryFor(loaded.value, db)).learnedTokens;
    if (parsed.value.memoryCapTokens < used) {
      return fail(409, "memory_full", `The learned notes use ≈${used} tokens. Delete or shorten notes before lowering the cap to ${parsed.value.memoryCapTokens}.`);
    }
  }
  const data: Record<string, unknown> = { ...parsed.value };
  if (data.metricCurrent !== undefined) Object.assign(data, { metricNote: null, metricUpdatedAt: new Date() });
  // A changed schedule counts from now, so editing it never fires a burst of missed slots.
  if (data.schedule !== undefined && data.schedule !== loaded.value.schedule) data.lastWokeAt = loaded.value.lastWokeAt ?? new Date();
  const row = await db.agent.update({ where: { id: loaded.value.id }, data });
  if (data.instructions !== undefined && (data.instructions ?? "") !== (loaded.value.instructions ?? "")) {
    await recordInstructionVersion(row.id, row.instructions ?? "", "edit", actor, {}, db);
    await refreshStaleSuggestions(row.id, db);
  }
  return { ok: true, value: await details(row, new Date(), db) };
}

/** Deletes the agent and its cycle history. Its tasks stay (agentId cleared); proposals stay. */
export async function deleteAgent(id: unknown, db: Db = prisma): Promise<AgentServiceResult<{ id: string; deleted: true }>> {
  const loaded = await loadAgent(id, db);
  if (!loaded.ok) return loaded;
  await db.agent.delete({ where: { id: loaded.value.id } });
  return { ok: true, value: { id: loaded.value.id, deleted: true } };
}

/**
 * Pause: no scheduled or triggered wakes until resumed (wake_agent still works). An in-flight
 * cycle finishes. Pausing a paused agent is a no-op; a blocked or completed one becomes paused.
 */
export async function pauseAgent(id: unknown, input: { reason?: unknown } = {}, db: Db = prisma): Promise<AgentServiceResult<AgentDetails>> {
  const loaded = await loadAgent(id, db);
  if (!loaded.ok) return loaded;
  if (input.reason !== undefined && input.reason !== null && typeof input.reason !== "string") return fail(400, "invalid_request", "'reason' must be a string.");
  const reason = typeof input.reason === "string" && input.reason.trim() ? input.reason.trim().slice(0, 500) : null;
  const row = loaded.value.status === "paused" && !reason
    ? loaded.value
    : await db.agent.update({ where: { id: loaded.value.id }, data: { status: "paused", statusReason: reason } });
  return { ok: true, value: await details(row, new Date(), db) };
}

/**
 * Resume: paused → active. A blocked agent becomes active only if its budgets now allow it
 * (raise the budget first, or wait for the weekly window to roll); otherwise 409
 * budget_exceeded and it stays blocked. A completed agent is refused — set its status with
 * update_agent to start working toward the goal again. Resuming an active agent is a no-op.
 */
export async function resumeAgent(id: unknown, db: Db = prisma): Promise<AgentServiceResult<AgentDetails>> {
  const loaded = await loadAgent(id, db);
  if (!loaded.ok) return loaded;
  const a = loaded.value;
  const now = new Date();
  if (a.status === "completed") return fail(409, "agent_completed", `${a.name} has reached its goal. Set its status to active with update_agent to work on it again.`);
  if (a.status === "active") return { ok: true, value: await details(a, now, db) };
  if (a.status === "blocked") {
    const reason = budgetBlockReason(budgetsOf(a), await agentSpend(a.id, now, db));
    if (reason) return fail(409, "budget_exceeded", `${a.name} stays blocked: ${reason} Raise the budget first.`);
  }
  const row = await db.agent.update({ where: { id: a.id }, data: { status: "active", statusReason: null } });
  return { ok: true, value: await details(row, now, db) };
}

/** Sets the success metric's current value (null clears it), with an optional note kept on the agent. */
export async function setAgentMetric(id: unknown, input: { value?: unknown; note?: unknown }, db: Db = prisma): Promise<AgentServiceResult<AgentDetails>> {
  const loaded = await loadAgent(id, db);
  if (!loaded.ok) return loaded;
  if (input.value === undefined) return fail(400, "invalid_request", "'value' is required (a number, or null to clear it).");
  if (input.value !== null && (typeof input.value !== "number" || !Number.isFinite(input.value))) {
    return fail(400, "invalid_request", "'value' must be a finite number or null.");
  }
  if (input.note !== undefined && input.note !== null && typeof input.note !== "string") return fail(400, "invalid_request", "'note' must be a string.");
  const note = typeof input.note === "string" && input.note.trim() ? input.note.trim() : null;
  if (note && note.length > 1000) return fail(400, "invalid_request", "'note' must be at most 1000 characters.");
  const row = await db.agent.update({
    where: { id: loaded.value.id },
    data: { metricCurrent: input.value as number | null, metricNote: note, metricUpdatedAt: new Date() },
  });
  return { ok: true, value: await details(row, new Date(), db) };
}

export interface CycleCostRow {
  id: string;
  trigger: string;
  triggerDetail: string | null;
  status: string;
  triage: string | null;
  tier: string | null;
  taskId: string | null;
  actions: number;
  summary: string | null;
  /** The short update it sent to the Inbox, null when it had nothing to report. */
  update: string | null;
  error: string | null;
  /** Triage call + planning run, in USD (null = nothing spent). */
  costUsd: number | null;
  triageCostUsd: number | null;
  tokens: number;
  createdAt: string;
  finishedAt: string | null;
}

/** A page of the agent's cycles, newest first, compact with the cost of each — list_agent_cycles. */
export async function listCyclesPage(
  agentId: unknown,
  input: { limit?: unknown; offset?: unknown; status?: unknown } = {},
  db: Db = prisma,
): Promise<AgentServiceResult<{ agentId: string; total: number; offset: number; nextOffset: number | null; totalCostUsd: number; cycles: CycleCostRow[] }>> {
  const loaded = await loadAgent(agentId, db);
  if (!loaded.ok) return loaded;
  const num = (v: unknown, dflt: number) => (v === undefined || v === null || v === "" ? dflt : Number(v));
  const limit = num(input.limit, 20);
  const offset = num(input.offset, 0);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return fail(400, "invalid_request", "'limit' must be an integer from 1 to 100.");
  if (!Number.isInteger(offset) || offset < 0) return fail(400, "invalid_request", "'offset' must be a non-negative integer.");
  const where: Record<string, unknown> = { agentId: loaded.value.id };
  if (input.status !== undefined && input.status !== null && input.status !== "") {
    if (typeof input.status !== "string") return fail(400, "invalid_request", "'status' must be a string.");
    where.status = input.status;
  }
  const [total, rows, sum] = await Promise.all([
    db.agentCycle.count({ where }),
    db.agentCycle.findMany({ where, orderBy: { createdAt: "desc" }, skip: offset, take: limit }),
    db.agentCycle.aggregate({ where, _sum: { estimatedCost: true } }),
  ]);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const cycles: CycleCostRow[] = rows.map((r: any) => {
    const c = serializeCycle(r, { includeInput: false });
    return {
      id: c.id,
      trigger: c.trigger,
      triggerDetail: c.triggerDetail,
      status: c.status,
      triage: c.triage?.result ?? null,
      tier: c.tier,
      taskId: c.taskId,
      actions: c.actions.length,
      summary: c.summary,
      update: c.update,
      error: c.error,
      costUsd: c.estimatedCost,
      triageCostUsd: c.triage?.cost ?? null,
      tokens: (c.inputTokens ?? 0) + (c.outputTokens ?? 0),
      createdAt: c.createdAt,
      finishedAt: c.finishedAt,
    };
  });
  return {
    ok: true,
    value: {
      agentId: loaded.value.id,
      total,
      offset,
      nextOffset: offset + cycles.length < total ? offset + cycles.length : null,
      totalCostUsd: sum._sum.estimatedCost ?? 0,
      cycles,
    },
  };
}

/**
 * Who a per-run MCP token's task is, for the self-modification guard: the agents owning the
 * task or any ancestor (parentTaskId chain, bounded), and whether it is an agent's cycle run
 * (AgentCycle.taskId, or the agent-cycle label). null when there's no calling task. A calling
 * task that no longer exists is treated as a cycle run of every agent (fail closed).
 */
export async function agentRunCaller(taskId: string | null | undefined, db: Db = prisma): Promise<AgentRunCaller | null> {
  if (!taskId) return null;
  const owners = new Set<string>();
  let isCycleRun = false;
  let cursor: string | null = taskId;
  const seen = new Set<string>();
  for (let depth = 0; cursor && depth < 20 && !seen.has(cursor); depth++) {
    seen.add(cursor);
    const t: { id: string; agentId: string | null; parentTaskId: string | null; labels: string | null } | null =
      await db.task.findUnique({ where: { id: cursor }, select: { id: true, agentId: true, parentTaskId: true, labels: true } });
    if (!t) {
      if (depth === 0) return { taskId, ownerAgentIds: [], isCycleRun: true };
      break;
    }
    if (t.agentId) owners.add(t.agentId);
    if (parseStoredStringList(t.labels).includes(CYCLE_TASK_LABEL)) isCycleRun = true;
    cursor = t.parentTaskId;
  }
  const cycles: { agentId: string }[] = await db.agentCycle.findMany({ where: { taskId: { in: [...seen] } }, select: { agentId: true } });
  if (cycles.length > 0) isCycleRun = true;
  return { taskId, ownerAgentIds: [...owners], isCycleRun, taskChain: [...seen], cycleAgentIds: [...new Set(cycles.map((c) => c.agentId))] };
}

/** Whether this run may save notes to `agentId`'s memory without asking: its own agent, with requireMemoryApproval off. */
export async function mayWriteOwnMemory(taskId: string, agentId: string, db: Db = prisma): Promise<boolean> {
  const caller = await agentRunCaller(taskId, db);
  if (!caller || !isOwnRunOf(caller, agentId)) return false;
  return (await db.agent.count({ where: { id: agentId, requireMemoryApproval: false } })) === 1;
}

/**
 * Wake an agent: queue one cycle (the worker runs it within ~30 s). Refused (409) while a cycle
 * is in flight, once the goal is reached, or while a budget is used up — that also sets the agent
 * blocked. A manual wake works on a paused agent, and on a blocked one whose budget was raised
 * (it becomes active again). Schedules and event triggers only wake active agents.
 */
export async function wakeAgent(
  id: unknown,
  opts: { trigger?: CycleTrigger; detail?: string | null; now?: Date } = {},
  db: Db = prisma,
): Promise<AgentServiceResult<PublicCycle>> {
  const loaded = await loadAgent(id, db);
  if (!loaded.ok) return loaded;
  const a = loaded.value;
  const trigger = opts.trigger ?? "manual";
  const now = opts.now ?? new Date();
  if (a.status === "completed") return fail(409, "agent_completed", `${a.name} has reached its goal. Set its status to active to wake it again.`);
  if (trigger !== "manual" && a.status !== "active") return fail(409, "agent_inactive", `${a.name} is ${a.status}.`);
  if (await inFlightCycle(a.id, db)) return fail(409, "cycle_in_flight", `${a.name} is already in a cycle. Wait for it to finish.`);

  const reason = budgetBlockReason(budgetsOf(a), await agentSpend(a.id, now, db));
  if (reason) {
    const wake = { trigger, detail: opts.detail ?? null, now };
    if (a.status !== "blocked") await blockAgent(a.id, reason, db, wake);
    else await recordBlockedCycle(a.id, reason, wake, db);
    return fail(409, "budget_exceeded", `${a.name} is blocked: ${reason} Raise the budget to continue.`);
  }

  // Claim the wake on lastWokeAt so two workers (or a click and the schedule) can't both queue one.
  const claim = await db.agent.updateMany({
    where: { id: a.id, lastWokeAt: a.lastWokeAt ?? null },
    data: { lastWokeAt: now, ...(a.status === "blocked" ? { status: "active", statusReason: null } : {}) },
  });
  if (claim.count !== 1) return fail(409, "cycle_in_flight", `${a.name} was just woken.`);
  // Everything that has happened so far is in this cycle's summary: don't let it trigger again.
  await db.agent.update({ where: { id: a.id }, data: { handledEvents: JSON.stringify(await currentEventKeys(a.id, db)) } });
  const cycle = await db.agentCycle.create({ data: { agentId: a.id, trigger, triggerDetail: opts.detail ?? null, status: "queued", createdAt: now } });
  return { ok: true, value: serializeCycle(cycle) };
}

export interface GivenAgentTask {
  id: string;
  title: string;
  status: string;
  started: boolean;
  agentId: string;
  outputType: string;
  repos: { alias: string; url: string }[];
}

/**
 * Give an agent a one-off task: no triage or planning, the task runs as the user wrote it,
 * with the agent's instructions, memory, repositories, team and connectors, capped by its
 * remaining token budget. Independent of the agent's wakes, so it works while the agent is
 * paused, completed or mid-cycle; refused (409) only while a budget is used up.
 */
export async function giveAgentTask(
  id: unknown,
  body: unknown,
  opts: { createdByUserId?: string | null; now?: Date } = {},
  db: Db = prisma,
): Promise<AgentServiceResult<GivenAgentTask>> {
  const loaded = await loadAgent(id, db);
  if (!loaded.ok) return loaded;
  const a = loaded.value;
  const parsed = parseAgentTaskInput(body);
  if (!parsed.ok) return fail(400, "invalid_request", parsed.message);
  const input = parsed.value;

  const budgets = budgetsOf(a);
  const spend = await agentSpend(a.id, opts.now ?? new Date(), db);
  const reason = budgetBlockReason(budgets, spend);
  if (reason) return fail(409, "budget_exceeded", `${a.name} can't take a task: ${reason} Raise the budget to continue.`);

  // The agent's own repositories are a hard limit; without any, choose from the saved and recent ones.
  const ownRepos = parseStoredRepos(a.repos);
  const pool: CatalogRepo[] = ownRepos.length ? ownRepos : await loadRepoCatalog();
  let repos: CatalogRepo[];
  if (input.repos) {
    const match = matchRepos(input.repos, pool);
    if (match.unknown.length) {
      return fail(400, "invalid_request", ownRepos.length
        ? `${a.name} is limited to ${ownRepos.map((r) => r.alias).join(", ")}; it can't use ${match.unknown.join(", ")}.`
        : `Unknown repositories: ${match.unknown.join(", ")}. Use saved or recently used ones.`);
    }
    repos = match.repos;
  } else {
    repos = mentionedRepos([input.title, input.description, input.context].filter(Boolean).join("\n"), pool);
    if (repos.length === 0) {
      repos = ownRepos.length ? ownRepos : mentionedRepos(`${a.name}\n${a.goal}\n${a.instructions}`, pool).slice(0, MAX_PLANNING_REPOS);
    }
  }
  if (input.outputType === "repository" && repos.length === 0) {
    return fail(400, "invalid_request", "Name the repository to change in 'repos'.");
  }

  const headroom = remainingBudget(budgets, spend);
  const outputType = repos.length === 0 ? "result" : input.outputType;
  const created = await createTaskFromInput({
    createdByUserId: a.createdByUserId ?? opts.createdByUserId ?? null,
    agentId: a.id,
    title: input.title,
    description: input.description,
    context: buildAssignedTaskContext(a, await loadMemoryBlock(a.id, db), input.context),
    repos: repos.map((r) => ({ url: r.url, alias: r.alias })),
    ...(outputType ? { outputType } : {}),
    ...(a.teamId ? { teamId: a.teamId } : {}),
    connectors: activeConnectors(a.connectors),
    labels: [AGENT_TASK_LABEL],
    allowSubtasks: false,
    autoStart: input.autoStart,
    ...(headroom.tokens !== null ? { tokenBudget: Math.max(1, Math.floor(headroom.tokens)) } : {}),
  });
  if (!created.ok) return created;
  const t = created.value;
  return {
    ok: true,
    value: { id: t.id, title: t.title, status: t.status, started: input.autoStart, agentId: a.id, outputType: t.outputType, repos: t.repos.map((r) => ({ alias: r.alias, url: r.url })) },
  };
}

// ---------------------------------------------------------------------------------------
// The cycle runner
// ---------------------------------------------------------------------------------------

async function lastResultLine(taskId: string, db: Db): Promise<string | null> {
  const row = await db.taskLog.findFirst({ where: { taskId, level: "info" }, orderBy: { createdAt: "desc" }, select: { content: true } });
  return row?.content ? String(row.content).replace(/## Test Plan[\s\S]*/i, "").trim() || null : null;
}

/** The last update the agent wrote itself, dismissed or not. */
async function lastReport(agentId: string, db: Db): Promise<{ at: Date; text: string } | null> {
  const row = await db.agentCycle.findFirst({ where: { agentId, updateKind: "report", finishedAt: { not: null } }, orderBy: { finishedAt: "desc" }, select: { update: true, finishedAt: true } });
  return row?.update ? { at: row.finishedAt, text: row.update } : null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function buildSummaryFor(a: any, cycle: any, spend: { week: Spend; goal: Spend }, availableRepos: CatalogRepo[], now: Date, db: Db): Promise<string> {
  const exclude = await cycleTaskIds(a.id, db);
  const taskSelect = { id: true, title: true, status: true, reviewStatus: true, prUrl: true, prUrls: true, changeRequestCount: true, updatedAt: true };
  const [open, live, pending, decided, cycles, memoryBlock, deleted, lastUpdate] = await Promise.all([
    db.task.findMany({ where: { agentId: a.id, id: { notIn: exclude }, isRecurringTemplate: false, status: { in: ACTIVE_TASK_STATUSES } }, select: taskSelect, orderBy: { createdAt: "asc" }, take: 30 }),
    db.task.findMany({
      where: { agentId: a.id, id: { notIn: exclude }, isRecurringTemplate: false, status: { in: [...FINISHED_TASK_STATUSES] }, updatedAt: { gte: new Date(now.getTime() - OUTCOME_LOOKBACK_MS) } },
      select: taskSelect, orderBy: { updatedAt: "desc" }, take: 30,
    }),
    db.taskProposal.findMany({ where: { agentId: a.id, status: { in: ["pending", "revising"] } }, select: { id: true, title: true }, orderBy: { createdAt: "desc" }, take: 30 }),
    db.taskProposal.findMany({
      where: { agentId: a.id, status: { in: ["accepted", "dismissed"] }, decidedAt: { gte: new Date(now.getTime() - OUTCOME_LOOKBACK_MS) } },
      select: { title: true, status: true, dismissReason: true }, orderBy: { decidedAt: "desc" }, take: 12,
    }),
    db.agentCycle.findMany({ where: { agentId: a.id, id: { not: cycle.id }, status: { in: ["completed", "idle", "failed", "blocked"] } }, orderBy: { createdAt: "desc" }, take: 3, select: { createdAt: true, status: true, summary: true, triageReason: true, error: true } }),
    // Pinned facts + active learned notes only — task history stays out of memory.
    loadMemoryBlock(a.id, db),
    db.agentTaskRecord.findMany({
      where: { agentId: a.id, isCycle: false, status: { in: [...FINISHED_TASK_STATUSES] }, taskUpdatedAt: { gte: new Date(now.getTime() - OUTCOME_LOOKBACK_MS) } },
      orderBy: { taskUpdatedAt: "desc" }, take: 30,
    }),
    lastReport(a.id, db),
  ]);
  // Finished tasks, with the ones deleted since in their place.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ended: any[] = [...live, ...deleted.map((r: any) => ({ ...r, id: r.taskId, updatedAt: r.taskUpdatedAt, deleted: true }))]
    .sort((x, y) => y.updatedAt.getTime() - x.updatedAt.getTime()).slice(0, 30);
  const outcomes: SummaryTask[] = [];
  // The user's decisions on these tasks: approvals (and by whom) and review comments.
  const shown = ended.slice(0, 12);
  const feedback = await feedbackByTask(shown.map((t: { id: string }) => t.id), db);
  for (const t of shown) {
    const f = feedback.get(t.id);
    outcomes.push({
      id: t.id, title: t.title, status: t.status, reviewStatus: t.reviewStatus, prUrl: t.prUrl, updatedAt: t.updatedAt,
      result: t.deleted ? t.result : await lastResultLine(t.id, db),
      deleted: t.deleted,
      approval: f?.approval ?? null,
      changeRequests: t.changeRequestCount ?? 0,
      reviewComments: f?.comments ?? [],
      prMerged: t.deleted ? t.prMerged : allPrsMerged(t.prUrls),
    });
  }
  return buildCycleSummary({
    agent: {
      name: a.name, goal: a.goal, successMetric: a.successMetric, metricTarget: a.metricTarget, metricCurrent: a.metricCurrent,
      instructions: a.instructions, memoryBlock, repos: parseStoredRepos(a.repos), availableRepos, maxNewTasksPerCycle: a.maxNewTasksPerCycle,
    },
    trigger: cycle.trigger,
    triggerDetail: cycle.triggerDetail,
    openTodos: open,
    recentOutcomes: [...outcomes, ...ended.slice(12)],
    pendingProposals: pending,
    recentDecisions: decided.map((d: { title: string; status: string; dismissReason: string | null }) => ({ title: d.title, status: d.status, reason: d.dismissReason })),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    recentCycles: cycles.map((c: any) => ({ createdAt: c.createdAt, status: c.status, summary: c.summary ?? c.triageReason ?? c.error ?? null })),
    lastUpdate,
    spend,
    budgets: budgetsOf(a),
    now,
  });
}

/**
 * Run a queued cycle up to its planning task: budget check, summary, triage (fast model), then —
 * only when there's work — create the planning run on the strong tier. Returns the cycle.
 */
export async function processQueuedCycle(cycleId: string, deps: CycleDeps = {}, now: Date = new Date(), db: Db = prisma): Promise<PublicCycle | null> {
  const claim = await db.agentCycle.updateMany({ where: { id: cycleId, status: "queued" }, data: { status: "triaging" } });
  if (claim.count !== 1) return null;
  const cycle = await db.agentCycle.findUnique({ where: { id: cycleId } });
  const finish = async (data: Record<string, unknown>) => endCycle(cycleId, { finishedAt: now, ...data }, db);
  try {
    const a = await db.agent.findUnique({ where: { id: cycle.agentId } });
    if (!a) return finish({ status: "failed", error: "The agent was deleted." });
    const budgets = budgetsOf(a);
    const spend = await agentSpend(a.id, now, db);
    const before = budgetBlockReason(budgets, spend);
    if (before) {
      await blockAgent(a.id, before, db);
      return finish({ status: "blocked", error: before });
    }
    // No repositories set → the agent works them out: offer the ones its goal names first.
    const ownRepos = parseStoredRepos(a.repos);
    const choosesRepos = ownRepos.length === 0;
    const catalog = choosesRepos ? await loadRepoCatalog() : [];
    const mentioned = mentionedRepos(`${a.name}\n${a.goal}\n${a.instructions}`, catalog);
    const available = [...mentioned, ...catalog.filter((r) => !mentioned.includes(r))].slice(0, MAX_CATALOG_REPOS);
    const summary = await buildSummaryFor(a, cycle, spend, available, now, db);
    await db.agentCycle.update({ where: { id: cycleId }, data: { inputSummary: summary } });

    // Triage: one cheap call on the fast model. No usable model or an unreadable reply → escalate.
    let cycleSpend: Spend = ZERO_SPEND;
    let triageNote: string | null = null;
    let pickedRepos: string[] | undefined;
    if (a.triageEnabled) {
      let verdict: ReturnType<typeof parseTriageReply> = { work: null, reason: "" };
      try {
        // In the cycle's trace, tagged with the agent.
        const traced = cycleContext({ agentId: a.id, agentName: a.name, cycleId, kind: "cycle" });
        const r = await context.with(traced, () => (deps.triage ?? defaultTriage)(summary));
        if (r) {
          verdict = parseTriageReply(r.text);
          pickedRepos = verdict.repos;
          cycleSpend = { usd: r.cost ?? 0, tokens: r.inputTokens + r.outputTokens };
          await db.agentCycle.update({
            where: { id: cycleId },
            data: {
              triageResult: verdict.work === null ? "unclear" : verdict.work ? "work" : "no_work",
              triageReason: verdict.reason || null, triageModel: r.model,
              triageInputTokens: r.inputTokens, triageOutputTokens: r.outputTokens, triageCost: r.cost,
            },
          });
        } else {
          triageNote = "No fast model was available for triage; went straight to planning.";
          await db.agentCycle.update({ where: { id: cycleId }, data: { triageResult: "skipped", triageReason: triageNote } });
        }
      } catch (err) {
        triageNote = `Triage failed (${err instanceof Error ? err.message : String(err)}); went straight to planning.`;
        await db.agentCycle.update({ where: { id: cycleId }, data: { triageResult: "skipped", triageReason: triageNote.slice(0, 500) } });
      }
      const totals = { inputTokens: cycleSpend.tokens || null, estimatedCost: cycleSpend.usd || null };
      if (verdict.work === false) {
        return finish({ status: "idle", summary: verdict.reason || "Nothing to do.", ...totals, outputTokens: null });
      }
      const after = budgetBlockReason(budgets, { week: addSpend(spend.week, cycleSpend), goal: addSpend(spend.goal, cycleSpend), cycle: cycleSpend });
      if (after) {
        await blockAgent(a.id, after, db);
        return finish({ status: "blocked", error: after, ...totals });
      }
    }

    // Planning: ONE read-only run on the strong tier, capped by the remaining headroom.
    const tier = "strong" as const;
    const headroom = remainingBudget(budgets, { week: addSpend(spend.week, cycleSpend), goal: addSpend(spend.goal, cycleSpend), cycle: cycleSpend });
    // Triage picks what to read; without its answer, use the repos the goal or instructions name.
    const repos = choosesRepos
      ? (pickedRepos ? matchRepos(pickedRepos, catalog).repos : mentioned).slice(0, MAX_PLANNING_REPOS)
      : ownRepos;
    const created = await createTaskFromInput({
      createdByUserId: a.createdByUserId ?? null,
      agentId: a.id,
      title: `Agent cycle: ${a.name}`,
      description: buildCycleDescription({ name: a.name, maxActions: a.maxNewTasksPerCycle, repoAliases: repos.map((r) => r.alias), hasTeam: !!a.teamId, choosesRepos: available.length > 0, requireTaskApproval: a.requireTaskApproval, requireMemoryApproval: a.requireMemoryApproval }),
      context: triageNote ? `${summary}\n\n(${triageNote})` : summary,
      repos: repos.map((r) => ({ url: r.url, alias: r.alias })),
      workload: "coding",
      outputType: "result",
      teamId: null,
      allowSubtasks: false,
      createValidationTask: false,
      connectors: activeConnectors(a.connectors),
      pushToMain: false,
      createPR: false,
      labels: [CYCLE_TASK_LABEL],
      autoStart: true,
      // No provider or model is written here: a stored provider would count as the user's pin, and
      // the run would sit on a rate limit instead of moving on. The worker picks the provider when
      // it runs (and hands off like any task), then that provider's strong model (planningRunModel()).
      // Explicit nulls keep a saved repo's own provider/model defaults out.
      aiProviderId: null,
      useSmartProvider: await smartProviderEnabled(db),
      model: null,
      ...(headroom.tokens !== null ? { tokenBudget: Math.floor(headroom.tokens) } : {}),
    });
    if (!created.ok) return finish({ status: "failed", error: `Couldn't start the planning run: ${created.message}`, estimatedCost: cycleSpend.usd || null });
    return serializeCycle(await db.agentCycle.update({ where: { id: cycleId }, data: { status: "planning", taskId: created.value.id, tier } }));
  } catch (err) {
    return finish({ status: "failed", error: `The cycle failed: ${err instanceof Error ? err.message : String(err)}` });
  }
}

/** Adds lines to a cycle's recorded actions, atomically (runs may record some at the same time). */
async function appendCycleActions(cycleId: string, actions: CycleAction[], db: Db): Promise<void> {
  if (actions.length === 0) return;
  await db.$transaction(actions.map((action) =>
    db.$executeRaw`UPDATE "AgentCycle" SET "actions" = json_insert(COALESCE("actions", '[]'), '$[#]', json(${JSON.stringify(action)})) WHERE "id" = ${cycleId}`));
}

/**
 * Record what one of the agent's own runs did to its memory through propose_memory_note: on the
 * cycle the run belongs to (its planning run, or a task that cycle created), else in the calling
 * task's log. Never throws — the note itself is already saved (or refused).
 */
export async function recordMemoryAction(caller: AgentRunCaller, agentId: string, action: { detail: string; warning?: boolean }, db: Db = prisma): Promise<void> {
  try {
    const cycle = await cycleOfRun(caller, agentId, db);
    if (cycle) return await appendCycleActions(cycle.id, [{ type: action.warning ? "warning" : "memory", detail: action.detail }], db);
    await db.taskLog.create({ data: { taskId: caller.taskId, level: "system", content: action.detail } });
  } catch (err) {
    console.error("Memory action not recorded:", err);
  }
}

/** The agent's cycle a run belongs to: it is its planning run, or the cycle planned it (or a parent task). */
export async function cycleOfRun(caller: AgentRunCaller, agentId: string, db: Db = prisma): Promise<{ id: string } | null> {
  const chain = caller.taskChain ?? [caller.taskId];
  const planning = await db.agentCycle.findFirst({ where: { agentId, taskId: { in: chain } }, select: { id: true } });
  if (planning) return planning;
  // A task created from an approved proposal is in the cycle's actions under the proposal's id.
  const proposals: { id: string }[] = await db.taskProposal.findMany({ where: { agentId, taskId: { in: chain } }, select: { id: true } });
  return db.agentCycle.findFirst({
    where: { agentId, OR: [...chain, ...proposals.map((p) => p.id)].map((id) => ({ actions: { contains: `"id":"${id}"` } })) },
    orderBy: { createdAt: "desc" },
    select: { id: true },
  });
}

/**
 * Finish a cycle whose planning run ended: read its actions, create the tasks (owned by the agent,
 * its team/connectors/repos, capped by the budget headroom) and proposals, update memory (cited notes
 * marked used, unused ones forgotten, its notes saved or queued for approval) and the metric,
 * record everything on the cycle, then re-check the budgets. Claimed atomically.
 */
export async function finalizeCycle(cycleId: string, deps: CycleDeps = {}, now: Date = new Date(), db: Db = prisma): Promise<PublicCycle | null> {
  const cycle = await db.agentCycle.findUnique({ where: { id: cycleId } });
  if (!cycle || cycle.status !== "planning") return null;
  const task = cycle.taskId ? await db.task.findUnique({ where: { id: cycle.taskId } }) : null;
  if (task && !FINISHED_TASK_STATUSES.has(task.status)) return null;
  const claim = await db.agentCycle.updateMany({ where: { id: cycleId, status: "planning" }, data: { status: "processing" } });
  if (claim.count !== 1) return null;

  const triage: Spend = { usd: cycle.triageCost ?? 0, tokens: (cycle.triageInputTokens ?? 0) + (cycle.triageOutputTokens ?? 0) };
  const run: Spend = task ? { usd: task.estimatedCost ?? 0, tokens: budgetTokensOf(task) } : ZERO_SPEND;
  const totals = {
    inputTokens: (cycle.triageInputTokens ?? 0) + (task ? tokensOf(task) - (task.outputTokens ?? 0) : 0) || null,
    outputTokens: (cycle.triageOutputTokens ?? 0) + (task?.outputTokens ?? 0) || null,
    estimatedCost: triage.usd + run.usd || null,
  };
  // Appended, never overwritten: the planning run may have recorded memory saves of its own
  // (recordMemoryAction()), and a failure half-way must not lose what was already done.
  const actions: CycleAction[] = [];
  let recorded = 0;
  const recordActions = async () => {
    const add = actions.slice(recorded);
    recorded = actions.length;
    await appendCycleActions(cycleId, add, db);
  };
  const finish = async (data: Record<string, unknown>) => endCycle(cycleId, { ...totals, finishedAt: now, ...data }, db);

  try {
    const a = await db.agent.findUnique({ where: { id: cycle.agentId } });
    if (!a) return finish({ status: "failed", error: "The agent was deleted." });
    if (!task || (task.status !== "completed" && task.status !== "no_changes")) {
      return finish({ status: "failed", error: task ? `The planning run ended as ${task.status}.` : "The planning run was deleted." });
    }
    // The planning run isn't work to review.
    await db.task.update({ where: { id: task.id }, data: { reviewStatus: "done" } });
    const ownRepos = parseStoredRepos(a.repos);
    const choosesRepos = ownRepos.length === 0;
    const repos = choosesRepos ? await loadRepoCatalog() : ownRepos;
    const written = (deps.readActions ?? readActionsFile)(task.id);
    const resolved = written !== null && choosesRepos ? resolveActionRepos(written, repos) : { raw: written, warnings: [] };
    const raw = resolved.raw;
    const parsed = raw === null ? null : parseAgentActions(raw, { repoAliases: repos.map((r) => r.alias), maxActions: a.maxNewTasksPerCycle });
    if (!parsed) return finish({ status: "failed", error: raw === null ? `The planning run didn't write ${ACTIONS_FILE}.` : `${ACTIONS_FILE} wasn't a JSON object.` });

    for (const w of [...resolved.warnings, ...parsed.warnings]) actions.push({ type: "warning", detail: w });
    const budgets = budgetsOf(a);
    const spend = await agentSpend(a.id, now, db);
    const block = budgetBlockReason(budgets, { ...spend, cycle: addSpend(triage, run) });
    const agentUpdate: Record<string, unknown> = {};
    // Memory: cited notes count as used, the memory clock advances (unused notes expire), and the
    // cycle's notes are saved (or wait on the Memory tab when the agent must ask first). That costs
    // nothing, so it happens even when a budget stops the cycle's other actions.
    for (const m of await applyCycleMemory(a.id, { id: cycleId, usedNotes: parsed.usedNotes, notes: parsed.memoryNotes }, now, db)) {
      actions.push({ type: m.warning ? "warning" : "memory", detail: m.detail });
    }
    await recordActions();
    if (parsed.metricCurrent !== null) {
      agentUpdate.metricCurrent = parsed.metricCurrent;
      agentUpdate.metricNote = null;
      agentUpdate.metricUpdatedAt = now;
      actions.push({ type: "metric", detail: `Metric now ${parsed.metricCurrent}${a.metricTarget !== null ? ` (target ${a.metricTarget})` : ""}.` });
    }

    if (block) {
      if (parsed.tasks.length + parsed.proposals.length > 0) {
        actions.push({ type: "warning", detail: `${parsed.tasks.length + parsed.proposals.length} action(s) not taken: ${block}` });
      }
    } else {
      const headroom = remainingBudget(budgets, spend);
      const share = (v: number | null) => (v === null || parsed.tasks.length === 0 ? null : v / parsed.tasks.length);
      let prevId: string | null = null;
      for (const [i, t] of parsed.tasks.entries()) {
        const taskRepos = t.repos ? repos.filter((r) => t.repos!.includes(r.alias)) : choosesRepos ? [] : repos;
        if (a.requireTaskApproval) {
          // The agent must ask first: the whole task waits as a proposal, created on approval (acceptProposal()).
          const row: { id: string } = await db.taskProposal.create({
            data: {
              agentId: a.id,
              repoUrl: taskRepos[0]?.url ?? "",
              repoKey: taskRepos[0] ? normalizeScope(taskRepos[0].url) : "",
              repoAlias: taskRepos[0]?.alias ?? "",
              title: t.title,
              description: t.description,
              rationale: "",
              taskPlan: serializeTaskPlan({
                repos: taskRepos.map((r) => ({ url: r.url, alias: r.alias })),
                context: buildAgentTaskContext(a, t.context),
                dependsOnProposalId: t.dependsOnPrevious ? prevId : null,
              }),
              createdAt: new Date(Date.now() + i), // keeps the planned order
            },
          });
          prevId = row.id;
          actions.push({ type: "proposal", id: row.id, title: t.title, detail: "Waiting for your approval." });
          continue;
        }
        const tokenBudget = capBudget(undefined, share(headroom.tokens));
        const created = await createTaskFromInput({
          createdByUserId: a.createdByUserId ?? null,
          agentId: a.id,
          title: t.title,
          description: t.description,
          context: buildAgentTaskContext(a, t.context),
          repos: taskRepos.map((r) => ({ url: r.url, alias: r.alias })),
          ...(taskRepos.length === 0 ? { outputType: "result" } : {}),
          ...(a.teamId ? { teamId: a.teamId } : {}),
          connectors: activeConnectors(a.connectors),
          labels: [AGENT_TASK_LABEL],
          allowSubtasks: false,
          autoStart: true,
          ...(t.dependsOnPrevious && prevId ? { dependsOnTaskId: prevId } : {}),
          ...(tokenBudget !== null ? { tokenBudget: Math.max(1, Math.floor(tokenBudget)) } : {}),
        });
        if (created.ok) {
          prevId = created.value.id;
          actions.push({ type: "task", id: created.value.id, title: t.title });
        } else {
          actions.push({ type: "warning", title: t.title, detail: `Task not created: ${created.message}` });
        }
      }
      for (const p of parsed.proposals) {
        const repo = (p.repo ? repos.find((r) => r.alias === p.repo) : choosesRepos ? null : repos[0]) ?? null;
        const row = await db.taskProposal.create({
          data: {
            agentId: a.id,
            repoUrl: repo?.url ?? "",
            repoKey: repo ? normalizeScope(repo.url) : "",
            repoAlias: repo?.alias ?? "",
            title: p.title,
            description: p.description,
            rationale: p.rationale,
          },
        });
        actions.push({ type: "proposal", id: row.id, title: p.title });
      }
      if (parsed.goalReached) {
        agentUpdate.status = "completed";
        agentUpdate.statusReason = parsed.summary || "The agent reported its goal reached.";
        actions.push({ type: "goal", detail: "Goal reached. The agent stops waking on its schedule." });
      }
    }
    if (Object.keys(agentUpdate).length) await db.agent.update({ where: { id: a.id }, data: agentUpdate });
    const created = actions.filter((x) => x.type === "task").length;
    const proposed = actions.filter((x) => x.type === "proposal").length;
    await db.taskLog.create({
      data: { taskId: task.id, level: "system", content: `Agent cycle: ${created} task(s) created, ${proposed} proposal(s) added${block ? `; blocked: ${block}` : ""}.` },
    }).catch(() => {});
    await recordActions();
    if (block) {
      await blockAgent(a.id, block, db);
      // The agent wrote its summary before the budget check, as if its actions had been taken.
      const lost = parsed.tasks.length + parsed.proposals.length;
      const summary = [lost > 0 ? `Not carried out: the ${lost} planned task(s)/proposal(s) were not created because a budget was reached.` : "", parsed.summary].filter(Boolean).join(" ");
      return finish({ status: "blocked", error: block, summary: summary || null });
    }
    // Its short update goes to the Inbox, unless it only says again what the last one did.
    const last = parsed.update ? await lastReport(a.id, db) : null;
    const update = parsed.update && !(last && sameUpdate(last.text, parsed.update)) ? { update: parsed.update, updateKind: "report" } : {};
    return finish({ status: "completed", summary: parsed.summary || null, ...update });
  } catch (err) {
    await recordActions().catch(() => {});
    return finish({ status: "failed", error: `Processing the actions failed: ${err instanceof Error ? err.message : String(err)}` });
  }
}

const MAX_HANDLED_EVENTS = 300;
const taskEventKey = (t: { id: string; status: string; retryCount?: number | null }) => `t:${t.id}:${t.status}:${t.retryCount ?? 0}`;
const proposalEventKey = (p: { id: string; status: string }) => `p:${p.id}:${p.status}`;

/**
 * Ended tasks / decided proposals of the agent since `since` that no earlier wake has seen — the
 * event triggers' input. Each outcome is keyed (task id + status + attempt), so a finished task
 * whose row is touched again later (PR sync, a review) doesn't count twice; a re-run that ends
 * again does.
 */
async function agentEvents(agentId: string, since: Date, handled: Set<string>, db: Db): Promise<AgentEvent[]> {
  const exclude = await cycleTaskIds(agentId, db);
  const [tasks, proposals] = await Promise.all([
    db.task.findMany({
      where: { agentId, id: { notIn: exclude }, status: { in: [...FINISHED_TASK_STATUSES] }, updatedAt: { gt: since } },
      select: { id: true, title: true, status: true, retryCount: true, updatedAt: true }, take: 50,
    }),
    db.taskProposal.findMany({ where: { agentId, decidedAt: { gt: since } }, select: { id: true, title: true, status: true, decidedAt: true }, take: 50 }),
  ]);
  const out: AgentEvent[] = [];
  for (const t of tasks) {
    const kind = taskEventKind(t.status);
    if (kind && !handled.has(taskEventKey(t))) out.push({ kind, at: t.updatedAt, id: t.id, title: t.title });
  }
  for (const p of proposals) {
    if (!handled.has(proposalEventKey(p))) out.push({ kind: "proposal_decided", at: p.decidedAt, id: p.id, title: p.title });
  }
  return out;
}

/** Keys of the agent's latest outcomes — stored at each wake, since that cycle's summary covers them. */
async function currentEventKeys(agentId: string, db: Db): Promise<string[]> {
  const exclude = await cycleTaskIds(agentId, db);
  const [tasks, proposals] = await Promise.all([
    db.task.findMany({
      where: { agentId, id: { notIn: exclude }, status: { in: [...FINISHED_TASK_STATUSES] } },
      select: { id: true, status: true, retryCount: true }, orderBy: { updatedAt: "desc" }, take: MAX_HANDLED_EVENTS,
    }),
    db.taskProposal.findMany({ where: { agentId, status: { in: ["accepted", "dismissed"] } }, select: { id: true, status: true }, orderBy: { decidedAt: "desc" }, take: 100 }),
  ]);
  return [...tasks.map(taskEventKey), ...proposals.map(proposalEventKey)];
}

/**
 * The worker's agent tick (every 30 s, one pass at a time): fail interrupted cycles, run queued
 * ones up to their planning task, finish cycles whose planning run ended, enforce budgets on
 * agents with open work, then queue a cycle for every active agent whose schedule is due or whose
 * event trigger fired.
 */
export async function runAgentCycleTick(now: Date = new Date(), deps: CycleDeps = {}, db: Db = prisma): Promise<{ queued: string[]; processed: number; finalized: number; blocked: string[] }> {
  const result = { queued: [] as string[], processed: 0, finalized: 0, blocked: [] as string[] };
  await endCyclesWhere(
    { status: { in: ["triaging", "processing"] }, createdAt: { lt: new Date(now.getTime() - STALE_CYCLE_MS) } },
    { status: "failed", error: "The cycle was interrupted (worker restart).", finishedAt: now },
    db,
  );

  const agents = await db.agent.findMany({ where: { status: { in: ["active", "paused", "blocked"] } } });
  for (const a of agents) {
    if (a.status === "blocked") continue;
    const reason = budgetBlockReason(budgetsOf(a), await agentSpend(a.id, now, db));
    if (reason) {
      await blockAgent(a.id, reason, db, { trigger: "budget", detail: null, now });
      result.blocked.push(a.name);
      continue;
    }
    if (a.status !== "active" || (await inFlightCycle(a.id, db))) continue;
    const state = { status: a.status, schedule: a.schedule, createdAt: a.createdAt, lastWokeAt: a.lastWokeAt, inFlight: false };
    let wake: { trigger: CycleTrigger; detail: string | null } | null = isScheduleDue(state, now, nextCronAfter) ? { trigger: "schedule", detail: a.schedule } : null;
    const triggers = parseStoredTriggers(a.triggers);
    if (!wake && triggers.length) {
      const handled = new Set(parseStoredStringList(a.handledEvents));
      wake = pickEventTrigger({ ...state, triggers }, await agentEvents(a.id, a.lastWokeAt ?? a.createdAt, handled, db), now);
    }
    if (!wake) continue;
    const r = await wakeAgent(a.id, { trigger: wake.trigger, detail: wake.detail, now }, db);
    if (r.ok) result.queued.push(a.name);
    else if (r.code === "budget_exceeded") result.blocked.push(a.name);
  }

  for (const c of await db.agentCycle.findMany({ where: { status: "queued" }, select: { id: true }, orderBy: { createdAt: "asc" } })) {
    if (await processQueuedCycle(c.id, deps, now, db)) result.processed++;
  }
  for (const c of await db.agentCycle.findMany({ where: { status: "planning" }, select: { id: true } })) {
    if (await finalizeCycle(c.id, deps, now, db)) result.finalized++;
  }
  // The weekly self-review of every active agent that has it on (skipped cheaply without feedback).
  await selfReviewTick(now, { call: deps.review }, db).catch((err) => console.error("Agent self-review tick failed:", err));
  return result;
}

// ---------------------------------------------------------------------------------------
// Sidebar
// ---------------------------------------------------------------------------------------

/** ShellData.agents: one row per agent, never throwing (the table may predate the migration). */
export async function loadShellAgents(now: Date = new Date(), db: Db = prisma, openItems?: InboxItem[]): Promise<AgentShellRow[]> {
  try {
    const agents = await db.agent.findMany({ orderBy: { createdAt: "asc" }, take: 20 });
    if (agents.length === 0) return [];
    const live = await loadAgentLiveContext(db, openItems);
    const out: AgentShellRow[] = [];
    for (const a of agents) {
      const inFlight = await inFlightCycle(a.id, db);
      const next = nextScheduledWake({ status: a.status, schedule: a.schedule, createdAt: a.createdAt, lastWokeAt: a.lastWokeAt, inFlight: !!inFlight }, now, nextCronAfter);
      const s = await liveStatusOf(a, live, !!inFlight, next, now, db);
      out.push(agentShellRowFrom(a, s, live.waiting.get(a.id)?.total ?? 0));
    }
    return out;
  } catch {
    return [];
  }
}
