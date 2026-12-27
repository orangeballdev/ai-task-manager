/**
 * Suggested tasks — the DB side and the service layer shared by the public /api/v1/task-proposals*, the MCP proposal tools
 * (src/lib/mcp/task-proposal-tools.ts) and the agent page's
 * Approvals tab. Pure rules live in task-suggestions.ts.
 *
 * Proposals are created by agents' cycles (src/lib/agents-store.ts, `agentId` set). Rows with a
 * `scanId` came from the per-repo scheduled scans that used to exist; they stay listable and can
 * still be accepted or dismissed, but nothing creates them any more (SuggestionScan is kept only
 * as their history).
 */
import { prisma } from "./db";
import { normalizeScope } from "./git-urls";
import { agentSpend } from "./agents-store";
import { budgetsOf, remainingBudget } from "./agents";
import { requestProposalChanges } from "./proposal-revision-store";
import { createTaskFromInput, type CreateTaskInput } from "./task-actions";
import { loadGitProviderSettings } from "./git-auth";
import { branchPreview, type BranchPreview } from "./task-branches";
import { loadAgentBranches, resolveBranchesForTask } from "./task-branches-store";
import {
  PROPOSAL_VIEWS,
  acceptedTaskContext,
  acceptedTaskText,
  isProposalView,
  normalizeDismissReason,
  parseTaskPlan,
  type TaskPlan,
} from "./task-suggestions";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any;

export type ProposalServiceErrorCode = "invalid_request" | "not_found" | "conflict";

export type ProposalServiceResult<T> =
  | { ok: true; value: T }
  | { ok: false; status: number; code: ProposalServiceErrorCode | string; message: string };

function fail(status: number, code: ProposalServiceErrorCode | string, message: string): ProposalServiceResult<never> {
  return { ok: false, status, code, message };
}

export interface PublicProposal {
  id: string;
  status: string;
  repoUrl: string;
  repoAlias: string;
  title: string;
  description: string;
  rationale: string;
  size: string;
  category: string;
  dismissReason: string | null;
  taskId: string | null;
  /** Set on proposals left by the old per-repo scans (history only). */
  scanId: string | null;
  /** The agent whose cycle proposed it (null on proposals from the old per-repo scans). */
  agentId: string | null;
  /** A task the agent planned that needs approval (its `requireTaskApproval` setting), not just an idea. */
  plannedTask: boolean;
  /** Every repository the task gets (names). */
  repos: string[];
  /**
   * Where the task will start and where its work will go, as settings are now (task-branches.ts).
   * Null once it's decided (the task has its own) or when it has no repository.
   */
  branches: BranchPreview | null;
  createdAt: string;
  decidedAt: string | null;
}

/** The repositories the proposal's task gets. */
function proposalRepos(p: { repoUrl: string; repoAlias: string; taskPlan?: string | null }): { url: string; alias: string }[] {
  const plan = parseTaskPlan(p.taskPlan);
  return plan ? plan.repos : p.repoUrl ? [{ url: p.repoUrl, alias: p.repoAlias }] : [];
}

/** The branches each open proposal's task would get if it were approved now, resolved as createTaskFromInput() will. */
export async function proposalBranches(
  rows: { id: string; status: string; agentId: string | null; repoUrl: string; repoAlias: string; taskPlan?: string | null }[],
  db: Db = prisma,
): Promise<Map<string, BranchPreview>> {
  const out = new Map<string, BranchPreview>();
  const open = rows.filter((p) => (p.status === "pending" || p.status === "revising") && proposalRepos(p).length > 0);
  if (open.length === 0) return out;
  const agentIds = [...new Set(open.map((p) => p.agentId))];
  const agents = new Map(await Promise.all(agentIds.map(async (id) => [id, await loadAgentBranches(id, db)] as const)));
  const { defaultBaseBranch } = await loadGitProviderSettings();
  for (const p of open) {
    const resolved = await resolveBranchesForTask({ repos: proposalRepos(p), agent: agents.get(p.agentId) ?? null });
    // Without a repository of its own the task is read-only (acceptProposal).
    out.set(p.id, branchPreview(resolved, { defaultBranch: defaultBaseBranch, pushes: Boolean(p.repoUrl) }));
  }
  return out;
}

async function withBranches(row: Parameters<typeof proposalBranches>[0][number], db: Db): Promise<PublicProposal> {
  return serializeProposal(row, (await proposalBranches([row], db)).get(row.id));
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function serializeProposal(p: any, branches?: BranchPreview): PublicProposal {
  const plan = parseTaskPlan(p.taskPlan);
  return {
    id: p.id,
    status: p.status,
    repoUrl: p.repoUrl,
    repoAlias: p.repoAlias,
    title: p.title,
    description: p.description,
    rationale: p.rationale,
    size: p.size,
    category: p.category,
    dismissReason: p.dismissReason ?? null,
    taskId: p.taskId ?? null,
    scanId: p.scanId ?? null,
    agentId: p.agentId ?? null,
    plannedTask: plan !== null,
    repos: plan ? plan.repos.map((r) => r.alias) : p.repoAlias ? [p.repoAlias] : [],
    branches: branches ?? null,
    createdAt: new Date(p.createdAt).toISOString(),
    decidedAt: p.decidedAt ? new Date(p.decidedAt).toISOString() : null,
  };
}

/** Pending proposals waiting for a decision. One indexed count. */
export async function countPendingProposals(db: Db = prisma): Promise<number> {
  try {
    return await db.taskProposal.count({ where: { status: "pending" } });
  } catch {
    return 0; // table missing before the migration ran — never break the layout
  }
}

/**
 * Proposals (default: pending), newest first, optionally for one repo (any URL form) or one
 * agent. Also returns the pending count.
 */
export async function listProposals(
  input: { status?: unknown; repoUrl?: unknown; agentId?: unknown; limit?: unknown } = {},
  db: Db = prisma,
): Promise<ProposalServiceResult<{ pendingCount: number; proposals: PublicProposal[] }>> {
  const status = input.status === undefined || input.status === null || input.status === "" ? "pending" : input.status;
  if (!isProposalView(status)) return fail(400, "invalid_request", `'status' must be one of: ${PROPOSAL_VIEWS.join(", ")}.`);
  const limitRaw = input.limit === undefined || input.limit === null || input.limit === "" ? 50 : Number(input.limit);
  if (!Number.isFinite(limitRaw) || limitRaw < 1) return fail(400, "invalid_request", "'limit' must be a positive number.");
  const where: Record<string, unknown> = {};
  if (status !== "all") where.status = status;
  if (input.repoUrl !== undefined && input.repoUrl !== null && input.repoUrl !== "") {
    if (typeof input.repoUrl !== "string") return fail(400, "invalid_request", "'repoUrl' must be a string.");
    where.repoKey = normalizeScope(input.repoUrl);
  }
  if (input.agentId !== undefined && input.agentId !== null && input.agentId !== "") {
    if (typeof input.agentId !== "string") return fail(400, "invalid_request", "'agentId' must be a string.");
    where.agentId = input.agentId.trim();
  }
  const rows = await db.taskProposal.findMany({
    where,
    orderBy: status === "pending" ? { createdAt: "desc" } : { updatedAt: "desc" },
    take: Math.min(200, Math.floor(limitRaw)),
  });
  const branches = await proposalBranches(rows, db);
  return {
    ok: true,
    value: {
      pendingCount: await countPendingProposals(db),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      proposals: rows.map((p: any) => serializeProposal(p, branches.get(p.id))),
    },
  };
}

export async function getProposal(id: unknown, db: Db = prisma): Promise<ProposalServiceResult<PublicProposal>> {
  if (typeof id !== "string" || !id.trim()) return fail(400, "invalid_request", "'id' is required.");
  const row = await db.taskProposal.findUnique({ where: { id: id.trim() } });
  if (!row) return fail(404, "not_found", `No suggested task with id '${id}'.`);
  return { ok: true, value: await withBranches(row, db) };
}

async function loadPending(id: unknown, db: Db) {
  if (typeof id !== "string" || !id.trim()) return fail(400, "invalid_request", "'id' is required.");
  const row = await db.taskProposal.findUnique({ where: { id: id.trim() } });
  if (!row) return fail(404, "not_found", `No suggested task with id '${id}'.`);
  if (row.status === "revising") return fail(409, "conflict", "That suggestion is being rewritten with your changes. Decide it when it's back for approval.");
  if (row.status !== "pending") return fail(409, "conflict", `That suggestion was already ${row.status}.`);
  return { ok: true as const, value: row };
}

/** What a planned task gets besides its text, repos and context — as if the cycle had created it. */
async function plannedTaskFields(
  plan: TaskPlan,
  agentId: string | null,
  db: Db,
): Promise<ProposalServiceResult<{ createdByUserId: string | null; fields: Partial<CreateTaskInput> }>> {
  const fields: Partial<CreateTaskInput> = { allowSubtasks: false };
  if (plan.dependsOnProposalId) {
    const prev = await db.taskProposal.findUnique({ where: { id: plan.dependsOnProposalId } });
    if (prev?.status === "pending" || prev?.status === "revising") return fail(409, "conflict", `This task builds on "${prev.title}". Decide that one first.`);
    if (prev?.taskId && (await db.task.findUnique({ where: { id: prev.taskId }, select: { id: true } }))) fields.dependsOnTaskId = prev.taskId;
  }
  const agent = agentId ? await db.agent.findUnique({ where: { id: agentId } }) : null;
  if (!agent) return { ok: true, value: { createdByUserId: null, fields } };
  if (agent.teamId) fields.teamId = agent.teamId;
  const headroom = remainingBudget({ ...budgetsOf(agent), cycleTokens: null }, await agentSpend(agent.id, new Date(), db));
  if (headroom.tokens !== null) fields.tokenBudget = Math.max(1, Math.floor(headroom.tokens));
  return { ok: true, value: { createdByUserId: agent.createdByUserId ?? null, fields } };
}

/**
 * Accept a proposal: creates a real task on the proposal's repo through createTaskFromInput(),
 * so the repo's saved defaults (priority, effort, budgets, provider/model, labels, team, git mode,
 * branch) and the agent's own branch settings apply exactly as for any other new task. Accepting is the go-ahead, so the task is queued
 * at once; `start: false` parks it in the backlog instead (disabled, To Do). `title`/`description` edit it first.
 * A task the agent planned (`taskPlan`) is created as planned: all its repos, context, the agent's
 * team and budget headroom, and its dependency — which must be decided first.
 */
export async function acceptProposal(
  id: unknown,
  body: { title?: unknown; description?: unknown; start?: unknown } = {},
  createdByUserId: string | null = null,
  db: Db = prisma,
): Promise<ProposalServiceResult<{ proposal: PublicProposal; task: { id: string; title: string; status: string; isEnabled: boolean } }>> {
  const loaded = await loadPending(id, db);
  if (!loaded.ok) return loaded;
  const p = loaded.value;
  if (body.start !== undefined && typeof body.start !== "boolean") return fail(400, "invalid_request", "'start' must be true or false.");
  const text = acceptedTaskText(p, body);
  if (!text.ok) return fail(400, "invalid_request", text.message);

  const plan = parseTaskPlan(p.taskPlan);
  const planned = plan ? await plannedTaskFields(plan, p.agentId, db) : null;
  if (planned && !planned.ok) return planned;

  // Claim it first so two clicks (or the page and the chat) can't create two tasks.
  const claimed = await db.taskProposal.updateMany({ where: { id: p.id, status: "pending" }, data: { status: "accepted", decidedAt: new Date() } });
  if (claimed.count !== 1) return fail(409, "conflict", "That suggestion was already decided.");

  const created = await createTaskFromInput({
    createdByUserId: createdByUserId ?? (planned?.ok ? planned.value.createdByUserId : null),
    title: text.title,
    description: text.description,
    context: (plan ? plan.context : acceptedTaskContext(p)) || undefined,
    // An agent's proposal may have no repo: it then runs as a read-only "result" task.
    repos: proposalRepos(p),
    ...(p.repoUrl ? {} : { outputType: "result" }),
    // Proposals from an agent's cycle become the agent's tasks (its budgets, its triggers).
    agentId: p.agentId ?? null,
    autoStart: body.start !== false,
    ...(planned?.ok ? planned.value.fields : {}),
  });
  if (!created.ok) {
    await db.taskProposal.update({ where: { id: p.id }, data: { status: "pending", decidedAt: null } });
    return created;
  }
  const updated = await db.taskProposal.update({
    where: { id: p.id },
    data: { taskId: created.value.id, title: text.title, description: text.description },
  });
  return {
    ok: true,
    value: {
      proposal: serializeProposal(updated),
      task: { id: created.value.id, title: created.value.title, status: created.value.status, isEnabled: created.value.isEnabled },
    },
  };
}

/** Dismiss a proposal, keeping the optional reason with it. */
export async function dismissProposal(id: unknown, body: { reason?: unknown } = {}, db: Db = prisma): Promise<ProposalServiceResult<PublicProposal>> {
  const loaded = await loadPending(id, db);
  if (!loaded.ok) return loaded;
  if (body.reason !== undefined && body.reason !== null && typeof body.reason !== "string") return fail(400, "invalid_request", "'reason' must be a string.");
  // Claimed on its status, so a rewrite requested meanwhile can't bring it back.
  const claimed = await db.taskProposal.updateMany({
    where: { id: loaded.value.id, status: "pending" },
    data: { status: "dismissed", decidedAt: new Date(), dismissReason: normalizeDismissReason(body.reason) },
  });
  if (claimed.count !== 1) return fail(409, "conflict", "That suggestion was already decided or is being rewritten.");
  const updated = await db.taskProposal.findUnique({ where: { id: loaded.value.id } });
  return { ok: true, value: serializeProposal(updated) };
}

export interface BulkOutcome {
  id: string;
  ok: boolean;
  error?: string;
  taskId?: string;
}

/** Accept or dismiss several proposals; each one succeeds or fails on its own. */
export async function bulkProposalAction(
  body: { ids?: unknown; action?: unknown; reason?: unknown; start?: unknown },
  createdByUserId: string | null = null,
  db: Db = prisma,
): Promise<ProposalServiceResult<{ results: BulkOutcome[] }>> {
  if (!Array.isArray(body.ids) || body.ids.length === 0 || !body.ids.every((x) => typeof x === "string")) {
    return fail(400, "invalid_request", "'ids' must be a non-empty list of suggestion ids.");
  }
  if (body.ids.length > 100) return fail(400, "invalid_request", "At most 100 ids at once.");
  if (body.action !== "accept" && body.action !== "dismiss") return fail(400, "invalid_request", "'action' must be 'accept' or 'dismiss'.");
  const results: BulkOutcome[] = [];
  // Oldest first, so a planned task is decided before the ones that build on it.
  const known: { id: string }[] = await db.taskProposal.findMany({ where: { id: { in: body.ids } }, orderBy: { createdAt: "asc" }, select: { id: true } });
  for (const id of new Set([...known.map((p) => p.id), ...(body.ids as string[])])) {
    if (body.action === "accept") {
      const r = await acceptProposal(id, { start: body.start }, createdByUserId, db);
      results.push(r.ok ? { id, ok: true, taskId: r.value.task.id } : { id, ok: false, error: r.message });
    } else {
      const r = await dismissProposal(id, { reason: body.reason }, db);
      results.push(r.ok ? { id, ok: true } : { id, ok: false, error: r.message });
    }
  }
  return { ok: true, value: { results } };
}

/** Route helper: POST …/{id}/accept | dismiss | request-changes. */
export async function runProposalAction(
  id: string,
  action: string,
  body: Record<string, unknown>,
  createdByUserId: string | null,
): Promise<ProposalServiceResult<unknown>> {
  if (action === "accept") return acceptProposal(id, body, createdByUserId);
  if (action === "dismiss") return dismissProposal(id, body);
  if (action === "request-changes") return requestProposalChanges(id, body);
  return fail(404, "not_found", `Unknown action '${action}'. Use accept, dismiss or request-changes.`);
}
