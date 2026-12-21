// Approval rules' DB half: rule CRUD and the requests/decisions audit log. Shared by the UI routes
// (/api/approval-rules, /api/approval-requests), /api/v1/approval-rules + /api/v1/approval-requests,
// the MCP tools (src/lib/mcp/approval-tools.ts), the Inbox (rule_approval items) and the worker
// gates (src/lib/approval-gates-runtime.ts). Pure rules in src/lib/approval-rules.ts. A decision
// is a shared mutation, so it lives in task-actions.ts (decideApprovalRequest).
import { prisma } from "./db";
import { normalizeScope } from "./git-urls";
import { getSavedRepos } from "./repos";
import { findSavedRepo } from "./repo-service";
import {
  APPROVAL_ACTION_META,
  describeRule,
  isApprovalAction,
  isRequestStatus,
  isRuleScope,
  parsePayload,
  parseRuleConfig,
  validateRuleInput,
  type ApprovalAction,
  type RuleColumns,
  type RuleConfig,
  type RuleInput,
  type RuleScope,
  type TaskRuleScope,
} from "./approval-rules";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any;

export type ApprovalResult<T> = { ok: true; value: T } | { ok: false; status: number; code: string; message: string };

function fail(status: number, code: string, message: string): ApprovalResult<never> {
  return { ok: false, status, code, message };
}

export interface ApprovalRuleRow {
  id: string;
  scope: string;
  scopeKey: string;
  repoUrl: string | null;
  agentId: string | null;
  action: string;
  effect: string;
  config: string;
  note: string | null;
  enabled: boolean;
  createdByUserId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface PublicApprovalRule {
  id: string;
  scope: RuleScope;
  repoUrl: string | null;
  agentId: string | null;
  /** The repo alias or agent name, when known. */
  targetName: string | null;
  action: ApprovalAction;
  actionLabel: string;
  effect: "require" | "allow";
  config: RuleConfig;
  note: string | null;
  enabled: boolean;
  /** One line: what the rule does. */
  description: string;
  createdAt: string;
  updatedAt: string;
}

export function toPublicRule(row: ApprovalRuleRow, targetName: string | null = null): PublicApprovalRule {
  const action = (isApprovalAction(row.action) ? row.action : "public_post") as ApprovalAction;
  return {
    id: row.id,
    scope: (isRuleScope(row.scope) ? row.scope : "global") as RuleScope,
    repoUrl: row.repoUrl,
    agentId: row.agentId,
    targetName,
    action,
    actionLabel: APPROVAL_ACTION_META[action].label,
    effect: row.effect === "allow" ? "allow" : "require",
    config: parseRuleConfig(row.config),
    note: row.note,
    enabled: row.enabled,
    description: describeRule(row, targetName),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function columnsOf(row: ApprovalRuleRow): RuleColumns {
  return {
    scope: row.scope as RuleScope,
    repoUrl: row.repoUrl,
    agentId: row.agentId,
    action: row.action as ApprovalAction,
    effect: row.effect === "allow" ? "allow" : "require",
    config: parseRuleConfig(row.config),
    note: row.note,
    enabled: row.enabled,
  };
}

async function targetNames(rows: ApprovalRuleRow[], db: Db): Promise<(r: ApprovalRuleRow) => string | null> {
  const agentIds = [...new Set(rows.map((r) => r.agentId).filter((x): x is string => !!x))];
  const agents: { id: string; name: string }[] = agentIds.length ? await db.agent.findMany({ where: { id: { in: agentIds } }, select: { id: true, name: true } }) : [];
  const agentName = new Map(agents.map((a) => [a.id, a.name]));
  const repos = rows.some((r) => r.scope === "repository") ? await getSavedRepos() : [];
  return (r) => {
    if (r.scope === "agent") return (r.agentId && agentName.get(r.agentId)) || null;
    if (r.scope === "repository") return (r.repoUrl && findSavedRepo(repos, r.repoUrl)?.alias) || r.repoUrl;
    return null;
  };
}

export interface RuleFilter {
  scope?: unknown;
  repoUrl?: unknown;
  agentId?: unknown;
  action?: unknown;
}

/** Rules, optionally for one scope / repo / agent / action. Global rules first, then by creation. */
export async function listApprovalRules(filter: RuleFilter = {}, db: Db = prisma): Promise<ApprovalResult<PublicApprovalRule[]>> {
  const where: Record<string, unknown> = {};
  if (filter.scope !== undefined && filter.scope !== null && filter.scope !== "") {
    if (!isRuleScope(filter.scope)) return fail(400, "invalid_request", "'scope' must be one of: global, repository, agent.");
    where.scope = filter.scope;
  }
  if (typeof filter.repoUrl === "string" && filter.repoUrl.trim()) {
    where.scope = "repository";
    where.scopeKey = normalizeScope(filter.repoUrl);
  }
  if (typeof filter.agentId === "string" && filter.agentId.trim()) {
    where.scope = "agent";
    where.agentId = filter.agentId.trim();
  }
  if (filter.action !== undefined && filter.action !== null && filter.action !== "") {
    if (!isApprovalAction(filter.action)) return fail(400, "invalid_request", "Unknown 'action'.");
    where.action = filter.action;
  }
  const rows: ApprovalRuleRow[] = await db.approvalRule.findMany({ where, orderBy: [{ createdAt: "asc" }] });
  const name = await targetNames(rows, db);
  const order: Record<string, number> = { global: 0, repository: 1, agent: 2 };
  return { ok: true, value: rows.sort((a, b) => (order[a.scope] ?? 0) - (order[b.scope] ?? 0)).map((r) => toPublicRule(r, name(r))) };
}

async function checkTarget(cols: RuleColumns, db: Db): Promise<ApprovalResult<{ scopeKey: string; repoUrl: string | null }>> {
  if (cols.scope === "repository") {
    const repo = findSavedRepo(await getSavedRepos(), cols.repoUrl ?? "");
    if (!repo) return fail(404, "not_found", "Repository rules are for saved repositories — save it on the Repositories page first.");
    return { ok: true, value: { scopeKey: normalizeScope(repo.url), repoUrl: repo.url } };
  }
  if (cols.scope === "agent") {
    const agent = await db.agent.findUnique({ where: { id: cols.agentId }, select: { id: true } });
    if (!agent) return fail(404, "not_found", `No agent found with id '${cols.agentId}'.`);
  }
  return { ok: true, value: { scopeKey: "", repoUrl: null } };
}

export async function createApprovalRule(input: RuleInput, userId: string | null = null, db: Db = prisma): Promise<ApprovalResult<PublicApprovalRule>> {
  const v = validateRuleInput(input);
  if (!v.ok) return fail(400, "invalid_request", v.error);
  const target = await checkTarget(v.value, db);
  if (!target.ok) return target;
  const row: ApprovalRuleRow = await db.approvalRule.create({
    data: {
      scope: v.value.scope,
      scopeKey: target.value.scopeKey,
      repoUrl: target.value.repoUrl,
      agentId: v.value.scope === "agent" ? v.value.agentId : null,
      action: v.value.action,
      effect: v.value.effect,
      config: JSON.stringify(v.value.config),
      note: v.value.note,
      enabled: v.value.enabled,
      createdByUserId: userId,
    },
  });
  const name = await targetNames([row], db);
  return { ok: true, value: toPublicRule(row, name(row)) };
}

/** Omitted fields stay as they are. The scope and its target can't be changed (delete and re-create). */
export async function updateApprovalRule(id: string, input: RuleInput, db: Db = prisma): Promise<ApprovalResult<PublicApprovalRule>> {
  const existing: ApprovalRuleRow | null = await db.approvalRule.findUnique({ where: { id } });
  if (!existing) return fail(404, "not_found", `No approval rule found with id '${id}'.`);
  if ((input.scope !== undefined && input.scope !== existing.scope) || input.repoUrl !== undefined || input.agentId !== undefined) {
    return fail(400, "invalid_request", "A rule's scope can't be changed — delete it and create a new one.");
  }
  const v = validateRuleInput(input, columnsOf(existing));
  if (!v.ok) return fail(400, "invalid_request", v.error);
  const row: ApprovalRuleRow = await db.approvalRule.update({
    where: { id },
    data: { action: v.value.action, effect: v.value.effect, config: JSON.stringify(v.value.config), note: v.value.note, enabled: v.value.enabled },
  });
  const name = await targetNames([row], db);
  return { ok: true, value: toPublicRule(row, name(row)) };
}

export async function deleteApprovalRule(id: string, db: Db = prisma): Promise<ApprovalResult<{ id: string }>> {
  const r = await db.approvalRule.deleteMany({ where: { id } });
  if (r.count === 0) return fail(404, "not_found", `No approval rule found with id '${id}'.`);
  return { ok: true, value: { id } };
}

/** Every enabled rule that could apply to a task with these repos / agent. */
export async function loadRulesForTask(scope: TaskRuleScope, db: Db = prisma): Promise<ApprovalRuleRow[]> {
  const or: Record<string, unknown>[] = [{ scope: "global" }];
  if (scope.repoScopes.length) or.push({ scope: "repository", scopeKey: { in: scope.repoScopes } });
  if (scope.agentId) or.push({ scope: "agent", agentId: scope.agentId });
  return db.approvalRule.findMany({ where: { enabled: true, OR: or } });
}

export function taskRuleScope(task: { agentId?: string | null; repos?: { url: string }[] }): TaskRuleScope {
  return { repoScopes: [...new Set((task.repos ?? []).map((r) => normalizeScope(r.url)))], agentId: task.agentId ?? null };
}

// ---------------------------------------------------------------------------------------
// Requests and decisions (the audit log)
// ---------------------------------------------------------------------------------------

export interface ApprovalRequestRow {
  id: string;
  taskId: string;
  taskTitle: string;
  agentId: string | null;
  repoUrls: string | null;
  action: string;
  phase: string;
  title: string;
  details: string | null;
  reason: string;
  ruleIds: string;
  payload: string;
  fingerprint: string;
  status: string;
  decisionNote: string | null;
  decidedByUserId: string | null;
  decidedVia: string | null;
  requestedAt: Date;
  decidedAt: Date | null;
  toldAt: Date | null;
  consumedAt: Date | null;
}

export interface PublicApprovalRequest {
  id: string;
  taskId: string;
  taskTitle: string;
  agentId: string | null;
  repoUrls: string[];
  action: string;
  actionLabel: string;
  phase: string;
  /** What will happen. */
  title: string;
  details: string | null;
  /** Why: the rule(s) that matched. */
  reason: string;
  ruleIds: string[];
  payload: Record<string, unknown>;
  status: string;
  decisionNote: string | null;
  decidedByUserId: string | null;
  decidedVia: string | null;
  requestedAt: string;
  decidedAt: string | null;
  consumedAt: string | null;
}

function jsonList(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export function toPublicRequest(r: ApprovalRequestRow): PublicApprovalRequest {
  return {
    id: r.id,
    taskId: r.taskId,
    taskTitle: r.taskTitle,
    agentId: r.agentId,
    repoUrls: jsonList(r.repoUrls),
    action: r.action,
    actionLabel: isApprovalAction(r.action) ? APPROVAL_ACTION_META[r.action].label : r.action,
    phase: r.phase,
    title: r.title,
    details: r.details,
    reason: r.reason,
    ruleIds: jsonList(r.ruleIds),
    payload: parsePayload(r.payload),
    status: r.status,
    decisionNote: r.decisionNote,
    decidedByUserId: r.decidedByUserId,
    decidedVia: r.decidedVia,
    requestedAt: r.requestedAt.toISOString(),
    decidedAt: r.decidedAt?.toISOString() ?? null,
    consumedAt: r.consumedAt?.toISOString() ?? null,
  };
}

export interface RequestFilter {
  status?: unknown;
  taskId?: unknown;
  agentId?: unknown;
  repoUrl?: unknown;
  action?: unknown;
  limit?: unknown;
}

/** The audit log: requests newest first, with their decisions. */
export async function listApprovalRequests(filter: RequestFilter = {}, db: Db = prisma): Promise<ApprovalResult<PublicApprovalRequest[]>> {
  const where: Record<string, unknown> = {};
  if (filter.status !== undefined && filter.status !== null && filter.status !== "" && filter.status !== "all") {
    if (filter.status === "decided") where.status = { in: ["approved", "rejected"] };
    else if (!isRequestStatus(filter.status)) return fail(400, "invalid_request", "'status' must be one of: pending, approved, rejected, cancelled, decided, all.");
    else where.status = filter.status;
  }
  if (typeof filter.taskId === "string" && filter.taskId.trim()) where.taskId = filter.taskId.trim();
  if (typeof filter.agentId === "string" && filter.agentId.trim()) where.agentId = filter.agentId.trim();
  if (filter.action !== undefined && filter.action !== null && filter.action !== "") {
    if (!isApprovalAction(filter.action)) return fail(400, "invalid_request", "Unknown 'action'.");
    where.action = filter.action;
  }
  let limit = 100;
  if (filter.limit !== undefined && filter.limit !== null && filter.limit !== "") {
    const n = Number(filter.limit);
    if (!Number.isInteger(n) || n < 1 || n > 500) return fail(400, "invalid_request", "'limit' must be a whole number from 1 to 500.");
    limit = n;
  }
  let rows: ApprovalRequestRow[] = await db.approvalRequest.findMany({ where, orderBy: { requestedAt: "desc" }, take: typeof filter.repoUrl === "string" && filter.repoUrl.trim() ? 2000 : limit });
  if (typeof filter.repoUrl === "string" && filter.repoUrl.trim()) {
    const key = normalizeScope(filter.repoUrl);
    rows = rows.filter((r) => jsonList(r.repoUrls).some((u) => normalizeScope(u) === key)).slice(0, limit);
  }
  return { ok: true, value: rows.map(toPublicRequest) };
}

export async function getApprovalRequest(id: string, db: Db = prisma): Promise<ApprovalResult<PublicApprovalRequest>> {
  const row: ApprovalRequestRow | null = await db.approvalRequest.findUnique({ where: { id } });
  if (!row) return fail(404, "not_found", `No approval request found with id '${id}'.`);
  return { ok: true, value: toPublicRequest(row) };
}

/** Pending requests whose task is waiting on them (the Inbox's rule_approval items). */
export async function loadPendingApprovalRequests(db: Db = prisma): Promise<{ request: ApprovalRequestRow; task: Record<string, unknown> | null }[]> {
  const rows: ApprovalRequestRow[] = await db.approvalRequest.findMany({ where: { status: "pending" }, orderBy: { requestedAt: "desc" }, take: 500 });
  if (rows.length === 0) return [];
  const tasks: { id: string; status: string }[] = await db.task.findMany({
    where: { id: { in: [...new Set(rows.map((r) => r.taskId))] } },
    select: { id: true, title: true, workload: true, status: true, reviewStatus: true, prSummary: true, prUrl: true, teamProgress: true, toolRequest: true, agentId: true, updatedAt: true, repos: { select: { alias: true } } },
  });
  const byId = new Map(tasks.map((t) => [t.id, t]));
  // A request made mid-run waits for the run to end (the task is parked then); one whose task is
  // gone or moved on isn't something to decide.
  return rows.filter((r) => byId.get(r.taskId)?.status === "awaiting_approval").map((r) => ({ request: r, task: byId.get(r.taskId) as unknown as Record<string, unknown> }));
}
