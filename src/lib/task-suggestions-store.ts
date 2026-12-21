/**
 * Suggested tasks — the DB side and the service layer shared by the Suggested page
 * (/api/task-proposals*), the public /api/v1/task-proposals* and the MCP proposal tools
 * (src/lib/mcp/task-proposal-tools.ts), plus the worker's scan cycle. Pure rules live in
 * task-suggestions.ts, the schedule maths in task-suggestions-schedule.ts.
 *
 * A scan is an ordinary Task (workload coding, outputType "result" = read-only: the worker never
 * commits or pushes) created with the repo's saved defaults — provider, model, effort and the
 * cost/token budgets — so its tokens and cost land in stats like any other task's. The agent
 * writes its proposals to `.task-suggestions.json`; once the task finishes, the worker's cycle
 * de-duplicates them and stores them as TaskProposal rows.
 */
import fs from "fs";
import path from "path";
import { prisma } from "./db";
import { normalizeScope } from "./git-urls";
import { getSavedRepos, repoSuggestionSettings, type SavedRepo } from "./repos";
import { findSavedRepo } from "./repo-service";
import { getWorkspacePath } from "./workspace";
import { createTaskFromInput } from "./task-actions";
import { isScanDue, nextScanAt } from "./task-suggestions-schedule";
import {
  DISMISSED_LOOKBACK_DAYS,
  PROPOSAL_VIEWS,
  RECENTLY_DONE_DAYS,
  SCAN_TASK_LABEL,
  SUGGESTIONS_FILE,
  acceptedTaskContext,
  acceptedTaskText,
  buildScanContext,
  buildScanDescription,
  dedupeProposals,
  isProposalView,
  normalizeDismissReason,
  parseProposalsFile,
  type KnownItem,
  type ProposalCandidate,
} from "./task-suggestions";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any;

export type ProposalServiceErrorCode = "invalid_request" | "not_found" | "conflict" | "repo_not_found";

export type ProposalServiceResult<T> =
  | { ok: true; value: T }
  | { ok: false; status: number; code: ProposalServiceErrorCode | string; message: string };

function fail(status: number, code: ProposalServiceErrorCode | string, message: string): ProposalServiceResult<never> {
  return { ok: false, status, code, message };
}

/** Task statuses that mean a scan's run hasn't finished yet. */
const ACTIVE_TASK_STATUSES = ["pending", "running", "paused", "throttled", "awaiting_approval"];
/** Statuses of a finished run. */
const FINISHED_TASK_STATUSES = new Set(["completed", "no_changes", "failed", "killed", "timedout"]);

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
  scanId: string | null;
  /** Set when an agent's cycle proposed it (instead of a repo scan). */
  agentId: string | null;
  createdAt: string;
  decidedAt: string | null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function serializeProposal(p: any): PublicProposal {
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
    createdAt: new Date(p.createdAt).toISOString(),
    decidedAt: p.decidedAt ? new Date(p.decidedAt).toISOString() : null,
  };
}

export interface PublicScan {
  id: string;
  repoUrl: string;
  repoAlias: string;
  trigger: string;
  status: string;
  taskId: string | null;
  maxProposals: number;
  proposalCount: number;
  duplicateCount: number;
  inputTokens: number | null;
  outputTokens: number | null;
  estimatedCost: number | null;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function serializeScan(s: any): PublicScan {
  return {
    id: s.id,
    repoUrl: s.repoUrl,
    repoAlias: s.repoAlias,
    trigger: s.trigger,
    status: s.status,
    taskId: s.taskId ?? null,
    maxProposals: s.maxProposals,
    proposalCount: s.proposalCount,
    duplicateCount: s.duplicateCount,
    inputTokens: s.inputTokens ?? null,
    outputTokens: s.outputTokens ?? null,
    estimatedCost: s.estimatedCost ?? null,
    error: s.error ?? null,
    createdAt: new Date(s.createdAt).toISOString(),
    finishedAt: s.finishedAt ? new Date(s.finishedAt).toISOString() : null,
  };
}

/** A saved repo's suggestion state for the Suggested page and list tools. */
export interface RepoSuggestionStatus {
  url: string;
  alias: string;
  enabled: boolean;
  schedule: string;
  maxProposals: number;
  nextScanAt: string | null;
  lastScan: PublicScan | null;
}

/** Pending proposals waiting for a decision — the nav badge. One indexed count. */
export async function countPendingProposals(db: Db = prisma): Promise<number> {
  try {
    return await db.taskProposal.count({ where: { status: "pending" } });
  } catch {
    return 0; // table missing before the migration ran — never break the layout
  }
}

/** Whether the scan's run is still queued or running (a missing task = finished). */
async function scanInFlight(repoKey: string, db: Db): Promise<boolean> {
  const scans = await db.suggestionScan.findMany({ where: { repoKey, status: "running" }, select: { taskId: true } });
  if (scans.length === 0) return false;
  const ids = scans.map((s: { taskId: string | null }) => s.taskId).filter(Boolean);
  if (ids.length === 0) return false;
  const active = await db.task.count({ where: { id: { in: ids }, status: { in: ACTIVE_TASK_STATUSES } } });
  return active > 0;
}

async function latestScan(repoKey: string, db: Db) {
  return db.suggestionScan.findFirst({ where: { repoKey }, orderBy: { createdAt: "desc" } });
}

/** Suggestion settings + last/next scan of every saved repo (opted in or not). */
export async function listRepoSuggestionStatus(now: Date = new Date(), db: Db = prisma): Promise<RepoSuggestionStatus[]> {
  const repos = await getSavedRepos();
  const out: RepoSuggestionStatus[] = [];
  for (const repo of repos) {
    const s = repoSuggestionSettings(repo);
    const key = normalizeScope(repo.url);
    const last = await latestScan(key, db);
    const inFlight = await scanInFlight(key, db);
    const next = nextScanAt({ enabled: s.enabled, schedule: s.schedule, enabledAt: s.enabledAt, lastScanAt: last?.createdAt ?? null, inFlight }, now);
    out.push({
      url: repo.url,
      alias: repo.alias,
      enabled: s.enabled,
      schedule: s.schedule,
      maxProposals: s.maxProposals,
      nextScanAt: next ? next.toISOString() : null,
      lastScan: last ? serializeScan(last) : null,
    });
  }
  return out;
}

/**
 * Proposals (default: pending), newest first, optionally for one repo (any URL form).
 * Also returns the pending count and each saved repo's suggestion status.
 */
export async function listProposals(
  input: { status?: unknown; repoUrl?: unknown; limit?: unknown } = {},
  db: Db = prisma,
): Promise<ProposalServiceResult<{ pendingCount: number; proposals: PublicProposal[]; repos: RepoSuggestionStatus[] }>> {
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
  const rows = await db.taskProposal.findMany({
    where,
    orderBy: status === "pending" ? { createdAt: "desc" } : { updatedAt: "desc" },
    take: Math.min(200, Math.floor(limitRaw)),
  });
  return {
    ok: true,
    value: {
      pendingCount: await countPendingProposals(db),
      proposals: rows.map(serializeProposal),
      repos: await listRepoSuggestionStatus(new Date(), db),
    },
  };
}

export async function getProposal(id: unknown, db: Db = prisma): Promise<ProposalServiceResult<PublicProposal>> {
  if (typeof id !== "string" || !id.trim()) return fail(400, "invalid_request", "'id' is required.");
  const row = await db.taskProposal.findUnique({ where: { id: id.trim() } });
  if (!row) return fail(404, "not_found", `No suggested task with id '${id}'.`);
  return { ok: true, value: serializeProposal(row) };
}

async function loadPending(id: unknown, db: Db) {
  if (typeof id !== "string" || !id.trim()) return fail(400, "invalid_request", "'id' is required.");
  const row = await db.taskProposal.findUnique({ where: { id: id.trim() } });
  if (!row) return fail(404, "not_found", `No suggested task with id '${id}'.`);
  if (row.status !== "pending") return fail(409, "conflict", `That suggestion was already ${row.status}.`);
  return { ok: true as const, value: row };
}

/**
 * Accept a proposal: creates a real task on the proposal's repo through createTaskFromInput(),
 * so the repo's saved defaults (priority, effort, budgets, provider/model, labels, team, git mode,
 * branch) apply exactly as for any other new task. `start: false` (default) parks it in the
 * backlog (disabled, To Do); `start: true` queues it at once. `title`/`description` edit it first.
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

  // Claim it first so two clicks (or the page and the chat) can't create two tasks.
  const claimed = await db.taskProposal.updateMany({ where: { id: p.id, status: "pending" }, data: { status: "accepted", decidedAt: new Date() } });
  if (claimed.count !== 1) return fail(409, "conflict", "That suggestion was already decided.");

  const created = await createTaskFromInput({
    createdByUserId,
    title: text.title,
    description: text.description,
    context: acceptedTaskContext(p) ?? undefined,
    // An agent's proposal may have no repo: it then runs as a read-only "result" task.
    repos: p.repoUrl ? [{ url: p.repoUrl, alias: p.repoAlias }] : [],
    ...(p.repoUrl ? {} : { outputType: "result" }),
    // Proposals from an agent's cycle become the agent's tasks (its budgets, its triggers).
    agentId: p.agentId ?? null,
    autoStart: body.start === true,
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

/** Dismiss a proposal. The optional reason is shown to later scans and blocks look-alikes for 90 days. */
export async function dismissProposal(id: unknown, body: { reason?: unknown } = {}, db: Db = prisma): Promise<ProposalServiceResult<PublicProposal>> {
  const loaded = await loadPending(id, db);
  if (!loaded.ok) return loaded;
  if (body.reason !== undefined && body.reason !== null && typeof body.reason !== "string") return fail(400, "invalid_request", "'reason' must be a string.");
  const updated = await db.taskProposal.update({
    where: { id: loaded.value.id },
    data: { status: "dismissed", decidedAt: new Date(), dismissReason: normalizeDismissReason(body.reason) },
  });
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
  for (const id of new Set(body.ids as string[])) {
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

/** Route helper: POST …/{id}/accept | dismiss. */
export async function runProposalAction(
  id: string,
  action: string,
  body: Record<string, unknown>,
  createdByUserId: string | null,
): Promise<ProposalServiceResult<unknown>> {
  if (action === "accept") return acceptProposal(id, body, createdByUserId);
  if (action === "dismiss") return dismissProposal(id, body);
  return fail(404, "not_found", `Unknown action '${action}' — use accept or dismiss.`);
}

/**
 * Everything a scan of `repoKey` must not propose again: open tasks on the repo and ones done in
 * the last 30 days, pending and accepted proposals, and proposals dismissed in the last 90 days.
 */
export async function knownItemsForRepo(repoKey: string, now: Date = new Date(), db: Db = prisma): Promise<KnownItem[]> {
  const doneSince = new Date(now.getTime() - RECENTLY_DONE_DAYS * 86_400_000);
  const dismissedSince = new Date(now.getTime() - DISMISSED_LOOKBACK_DAYS * 86_400_000);
  const scanTaskIds = (await db.suggestionScan.findMany({ where: { repoKey, taskId: { not: null } }, select: { taskId: true } }))
    .map((s: { taskId: string }) => s.taskId);
  // Repo URLs aren't stored normalised, so match the scope in JS over a bounded window of tasks.
  const tasks: { id: string; title: string; description: string; status: string; reviewStatus: string | null; updatedAt: Date; repos: { url: string }[] }[] =
    await db.task.findMany({
      where: { isRecurringTemplate: false, id: { notIn: scanTaskIds }, status: { not: "killed" }, OR: [{ reviewStatus: null }, { reviewStatus: { not: "done" } }, { updatedAt: { gte: doneSince } }] },
      select: { id: true, title: true, description: true, status: true, reviewStatus: true, updatedAt: true, repos: { select: { url: true } } },
      orderBy: { updatedAt: "desc" },
      take: 1000,
    });
  const items: KnownItem[] = [];
  for (const t of tasks) {
    if (!t.repos.some((r) => normalizeScope(r.url) === repoKey)) continue;
    items.push({ kind: "task", title: t.title, description: t.description });
  }
  const proposals: { title: string; description: string; status: string; dismissReason: string | null; decidedAt: Date | null }[] =
    await db.taskProposal.findMany({
      where: {
        repoKey,
        OR: [{ status: "pending" }, { status: "accepted" }, { status: "dismissed", decidedAt: { gte: dismissedSince } }],
      },
      select: { title: true, description: true, status: true, dismissReason: true, decidedAt: true },
      orderBy: { createdAt: "desc" },
      take: 500,
    });
  for (const p of proposals) {
    items.push({ kind: p.status as KnownItem["kind"], title: p.title, description: p.description, reason: p.dismissReason });
  }
  return items;
}

/** The account that created the most recent task on the repo, or null. */
async function latestRepoTaskOwner(repoKey: string, db: Db): Promise<string | null> {
  const rows: { createdByUserId: string | null; repos: { url: string }[] }[] = await db.task.findMany({
    where: { createdByUserId: { not: null } },
    select: { createdByUserId: true, repos: { select: { url: true } } },
    orderBy: { createdAt: "desc" },
    take: 200,
  });
  return rows.find((t) => t.repos.some((r) => normalizeScope(r.url) === repoKey))?.createdByUserId ?? null;
}

/**
 * Start a scan of a saved repo: one SuggestionScan row plus the read-only scan Task, created with
 * the repo's saved defaults (provider, model, effort, priority, cost and token budgets). Refuses
 * (409) while one is already in flight. Used by "Scan now" (`trigger: "manual"`) and the worker's
 * schedule (`trigger: "schedule"`).
 */
export async function startSuggestionScan(
  repoUrl: unknown,
  opts: { trigger?: "manual" | "schedule"; createdByUserId?: string | null; now?: Date } = {},
  db: Db = prisma,
): Promise<ProposalServiceResult<{ scan: PublicScan; task: { id: string; title: string } }>> {
  if (typeof repoUrl !== "string" || !repoUrl.trim()) return fail(400, "invalid_request", "'repoUrl' is required.");
  const repo = findSavedRepo(await getSavedRepos(), repoUrl);
  if (!repo) return fail(404, "repo_not_found", `No saved repository matches "${repoUrl.trim()}". Save it on the Repositories page first.`);
  return startScanForRepo(repo, opts, db);
}

async function startScanForRepo(
  repo: SavedRepo,
  opts: { trigger?: "manual" | "schedule"; createdByUserId?: string | null; now?: Date },
  db: Db,
): Promise<ProposalServiceResult<{ scan: PublicScan; task: { id: string; title: string } }>> {
  const repoKey = normalizeScope(repo.url);
  if (await scanInFlight(repoKey, db)) return fail(409, "conflict", `A scan of ${repo.alias} is already queued or running.`);
  const settings = repoSuggestionSettings(repo);
  const known = await knownItemsForRepo(repoKey, opts.now, db);
  // A scheduled scan has no signed-in user; borrow the owner of the repo's latest task so the
  // clone uses that account's SSH keys (resolveTaskOwnerId()), as their own tasks do.
  const owner = opts.createdByUserId ?? (opts.trigger === "schedule" ? await latestRepoTaskOwner(repoKey, db) : null);
  const created = await createTaskFromInput({
    createdByUserId: owner,
    title: `Suggest tasks: ${repo.alias}`,
    description: buildScanDescription({ alias: repo.alias, maxProposals: settings.maxProposals }),
    context: buildScanContext(known) ?? undefined,
    repos: [{ url: repo.url, alias: repo.alias }],
    // Read-only: a "result" task clones the repo as context and never commits, pushes or opens a PR.
    workload: "coding",
    outputType: "result",
    // A single agent, no fan-out, no follow-up, no connectors — whatever the repo's defaults say.
    teamId: null,
    allowSubtasks: false,
    createValidationTask: false,
    connectors: [],
    pushToMain: false,
    createPR: false,
    labels: [SCAN_TASK_LABEL],
    autoStart: true,
  });
  if (!created.ok) {
    // A scheduled scan that can't start (e.g. the coding workload is disabled) is recorded as a
    // failed scan, so the schedule moves on to the next slot instead of retrying every poll.
    if (opts.trigger === "schedule") {
      await db.suggestionScan.create({
        data: {
          repoUrl: repo.url, repoKey, repoAlias: repo.alias, trigger: "schedule", status: "failed",
          maxProposals: settings.maxProposals, error: created.message, finishedAt: opts.now ?? new Date(),
          ...(opts.now && { createdAt: opts.now }),
        },
      });
    }
    return created;
  }
  const scan = await db.suggestionScan.create({
    data: {
      repoUrl: repo.url,
      repoKey,
      repoAlias: repo.alias,
      trigger: opts.trigger ?? "manual",
      status: "running",
      taskId: created.value.id,
      maxProposals: settings.maxProposals,
      ...(opts.now && { createdAt: opts.now }),
    },
  });
  return { ok: true, value: { scan: serializeScan(scan), task: { id: created.value.id, title: created.value.title } } };
}

/** Read the agent's proposals file from the scan task's workspace (null when it isn't there). */
export function readProposalsFile(taskId: string): string | null {
  try {
    return fs.readFileSync(path.join(getWorkspacePath(taskId), SUGGESTIONS_FILE), "utf8");
  } catch {
    return null;
  }
}

/**
 * Finish a scan whose task has ended: on success, parse the proposals file, de-duplicate it
 * against everything known about the repo (dedupeProposals()) and store what's left (≤ the cap);
 * on failure, record the error. Copies the run's tokens and cost onto the scan and moves the scan
 * task to Done. Claimed atomically, so two workers can't finish one scan twice.
 */
export async function finalizeSuggestionScan(
  scanId: string,
  opts: { readFile?: (taskId: string) => string | null; now?: Date } = {},
  db: Db = prisma,
): Promise<PublicScan | null> {
  const scan = await db.suggestionScan.findUnique({ where: { id: scanId } });
  if (!scan || scan.status !== "running") return null;
  const task = scan.taskId ? await db.task.findUnique({ where: { id: scan.taskId } }) : null;
  if (task && !FINISHED_TASK_STATUSES.has(task.status)) return null;
  const claim = await db.suggestionScan.updateMany({ where: { id: scan.id, status: "running" }, data: { status: "processing" } });
  if (claim.count !== 1) return null;
  try {
    return await processFinishedScan(scan, task, opts, db);
  } catch (err) {
    // Never leave a scan stuck in "processing".
    const message = err instanceof Error ? err.message : String(err);
    return serializeScan(await db.suggestionScan.update({ where: { id: scan.id }, data: { status: "failed", error: `Processing the proposals failed: ${message}`, finishedAt: opts.now ?? new Date() } }));
  }
}

async function processFinishedScan(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  scan: any,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  task: any,
  opts: { readFile?: (taskId: string) => string | null; now?: Date },
  db: Db,
): Promise<PublicScan> {
  const usage = {
    inputTokens: task ? (task.inputTokens ?? 0) + (task.cacheReadTokens ?? 0) + (task.cacheCreationTokens ?? 0) || null : null,
    outputTokens: task?.outputTokens ?? null,
    estimatedCost: task?.estimatedCost ?? null,
  };
  const finish = async (data: Record<string, unknown>) =>
    serializeScan(await db.suggestionScan.update({ where: { id: scan.id }, data: { ...usage, finishedAt: opts.now ?? new Date(), ...data } }));

  if (!task || (task.status !== "completed" && task.status !== "no_changes")) {
    return finish({ status: "failed", error: task ? `The scan task ended as ${task.status}.` : "The scan task was deleted." });
  }
  const raw = (opts.readFile ?? readProposalsFile)(task.id);
  const candidates: ProposalCandidate[] | null = raw === null ? null : parseProposalsFile(raw);
  // Done with the scan task itself — it isn't work to review.
  await db.task.update({ where: { id: task.id }, data: { reviewStatus: "done" } });
  if (candidates === null) {
    return finish({
      status: "failed",
      error: raw === null ? `The agent didn't write ${SUGGESTIONS_FILE}.` : `${SUGGESTIONS_FILE} wasn't a JSON list of proposals.`,
    });
  }
  const known = await knownItemsForRepo(scan.repoKey, opts.now, db);
  const { kept, duplicates } = dedupeProposals(candidates, known, scan.maxProposals);
  for (const c of kept) {
    await db.taskProposal.create({
      data: {
        scanId: scan.id,
        repoUrl: scan.repoUrl,
        repoKey: scan.repoKey,
        repoAlias: scan.repoAlias,
        title: c.title,
        description: c.description,
        rationale: c.rationale,
        size: c.size,
        category: c.category,
      },
    });
  }
  await db.taskLog
    .create({
      data: {
        taskId: task.id,
        level: "system",
        content: `Suggested tasks: ${kept.length} new proposal${kept.length === 1 ? "" : "s"} added to the Suggested inbox` +
          (duplicates.length ? `, ${duplicates.length} skipped as duplicates of open tasks or earlier proposals` : "") + ".",
      },
    })
    .catch(() => {});
  return finish({ status: "completed", proposalCount: kept.length, duplicateCount: duplicates.length });
}

/**
 * The worker's scan cycle (every poll, throttled by the caller): finish scans whose task has
 * ended, then start a scheduled scan for every opted-in repo that is due. Returns what it did.
 */
export async function runSuggestionScanCycle(now: Date = new Date(), db: Db = prisma): Promise<{ finalized: number; started: string[] }> {
  let finalized = 0;
  const running = await db.suggestionScan.findMany({ where: { status: "running" }, select: { id: true } });
  for (const s of running) {
    if (await finalizeSuggestionScan(s.id, { now }, db)) finalized++;
  }
  const started: string[] = [];
  for (const repo of await getSavedRepos()) {
    const settings = repoSuggestionSettings(repo);
    if (!settings.enabled) continue;
    const repoKey = normalizeScope(repo.url);
    const last = await latestScan(repoKey, db);
    const due = isScanDue(
      { enabled: true, schedule: settings.schedule, enabledAt: settings.enabledAt, lastScanAt: last?.createdAt ?? null, inFlight: await scanInFlight(repoKey, db) },
      now,
    );
    if (!due) continue;
    const r = await startScanForRepo(repo, { trigger: "schedule", now }, db);
    if (r.ok) started.push(repo.alias);
    else console.error(`Suggested tasks: couldn't start the scheduled scan of ${repo.alias}: ${r.message}`);
  }
  return { finalized, started };
}
