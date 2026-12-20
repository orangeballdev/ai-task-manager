/**
 * Repo memory — the DB side (Memory rows, the budget setting, per-task injection
 * bookkeeping) and the service layer shared by the Repositories page's /api/repos/memory,
 * the public /api/v1/repos/memory and the MCP memory tools. Rules live in the pure
 * src/lib/repo-memory.ts.
 */
import { prisma } from "./db";
import { normalizeScope } from "./git-urls";
import { getSavedRepos, isRepoMemoryEnabled, type SavedRepo } from "./repos";
import { findSavedRepo } from "./repo-service";
import {
  EMPTY_SELECTION,
  MAX_ACTIVE_LESSONS,
  MAX_LESSON_CHARS,
  MEMORY_CATEGORIES,
  MEMORY_TOKEN_BUDGET_SETTING_KEY,
  MAX_MEMORY_TOKEN_BUDGET,
  USER_CONFIDENCE,
  AUTO_CONFIDENCE,
  isMemoryCategory,
  normalizeLessonText,
  parseIdList,
  parseMemoryBudget,
  planArchival,
  planConsolidation,
  selectLessons,
  type ExtractedLesson,
  type LessonSelection,
  type StoredLesson,
} from "./repo-memory";

interface MemoryRow {
  id: string;
  scope: string;
  scopeKey: string;
  text: string;
  category: string;
  source: string;
  sourceTaskIds: string;
  confidence: number;
  pinned: boolean;
  status: string;
  useCount: number;
  lastUsedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export function toStoredLesson(r: MemoryRow): StoredLesson {
  return {
    id: r.id,
    text: r.text,
    category: r.category,
    confidence: r.confidence,
    useCount: r.useCount,
    pinned: r.pinned,
    source: r.source,
    status: r.status,
    sourceTaskIds: parseIdList(r.sourceTaskIds),
    createdAt: r.createdAt,
    lastUsedAt: r.lastUsedAt,
  };
}

/** A lesson as returned to the UI, REST and MCP clients. */
export function serializeMemory(r: MemoryRow) {
  return {
    id: r.id,
    scope: r.scope,
    text: r.text,
    category: r.category,
    source: r.source,
    sourceTaskIds: parseIdList(r.sourceTaskIds),
    confidence: r.confidence,
    pinned: r.pinned,
    status: r.status,
    useCount: r.useCount,
    lastUsedAt: r.lastUsedAt?.toISOString() ?? null,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  };
}
export type PublicMemory = ReturnType<typeof serializeMemory>;

/** The memory key of a repo URL: its normalized scope, so SSH and HTTPS share lessons. */
export function repoMemoryKey(url: string): string {
  return normalizeScope(url);
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

/** Global injection budget in tokens (Setting `repo_memory_token_budget`, default 400; 0 = inject nothing). */
export async function getMemoryTokenBudget(): Promise<number> {
  const row = await prisma.setting.findUnique({ where: { key: MEMORY_TOKEN_BUDGET_SETTING_KEY } });
  return parseMemoryBudget(row?.value);
}

/** The saved repos among `urls` that have memory switched on, de-duplicated by memory key. */
export async function memoryEnabledRepoKeys(urls: (string | null | undefined)[], saved?: SavedRepo[]): Promise<string[]> {
  const repos = saved ?? (await getSavedRepos());
  const keys = new Set<string>();
  for (const url of urls) {
    if (!url) continue;
    const repo = findSavedRepo(repos, url);
    if (isRepoMemoryEnabled(repo)) keys.add(repoMemoryKey(repo!.url));
  }
  return [...keys];
}

// ---------------------------------------------------------------------------
// Injection
// ---------------------------------------------------------------------------

export interface TaskForMemory {
  id: string;
  title: string;
  description: string;
  repos: { url: string | null }[];
}

/**
 * The "Repo lessons" section for a task: active lessons of its memory-enabled repos, chosen
 * within the global budget. Read-only (the preview route uses it too); the worker records the
 * injection with {@link recordInjection}. Never throws — memory must not block a run.
 */
export async function selectLessonsForTask(task: TaskForMemory): Promise<LessonSelection & { budget: number }> {
  try {
    const budget = await getMemoryTokenBudget();
    if (budget <= 0 || task.repos.length === 0) return { ...EMPTY_SELECTION, budget };
    const keys = await memoryEnabledRepoKeys(task.repos.map((r) => r.url));
    if (keys.length === 0) return { ...EMPTY_SELECTION, budget };
    const rows: MemoryRow[] = await prisma.memory.findMany({
      where: { scope: "repo", scopeKey: { in: keys }, status: "active" },
    });
    return { ...selectLessons(rows.map(toStoredLesson), `${task.title}\n${task.description}`, budget), budget };
  } catch (err) {
    console.error("Repo memory selection failed (non-fatal):", err);
    return { ...EMPTY_SELECTION, budget: 0 };
  }
}

/** Records what a run injected: on the task (tokens + ids) and on each lesson (used now). */
export async function recordInjection(taskId: string, sel: LessonSelection): Promise<void> {
  await prisma.task.update({
    where: { id: taskId },
    data: { memoryTokens: sel.tokens, memoryLessonIds: sel.ids.length ? JSON.stringify(sel.ids) : null },
  });
  if (sel.ids.length) {
    await prisma.memory.updateMany({
      where: { id: { in: sel.ids } },
      data: { lastUsedAt: new Date(), useCount: { increment: 1 } },
    });
  }
}

// ---------------------------------------------------------------------------
// Consolidation (after an extraction)
// ---------------------------------------------------------------------------

/**
 * Saves extracted lessons for one repo: merges near-duplicates, replaces contradicted
 * lessons, then archives the lowest-value ones beyond {@link MAX_ACTIVE_LESSONS}.
 * Returns the ids added and merged.
 */
export async function saveExtractedLessons(scopeKey: string, candidates: ExtractedLesson[], sourceTaskId: string): Promise<{ added: string[]; merged: string[]; archived: string[] }> {
  if (candidates.length === 0) return { added: [], merged: [], archived: [] };
  const existing: MemoryRow[] = await prisma.memory.findMany({ where: { scope: "repo", scopeKey, status: "active" } });
  const plan = planConsolidation(existing.map(toStoredLesson), candidates, sourceTaskId);
  // One batch transaction (no interactive transactions on this adapter): merges, the
  // archive of contradicted lessons, then the inserts — whose rows come back last.
  const ops = [
    ...plan.merge.map((m) => prisma.memory.update({
      where: { id: m.id },
      data: { confidence: m.confidence, useCount: m.useCount, sourceTaskIds: JSON.stringify(m.sourceTaskIds) },
    })),
    ...(plan.replace.length ? [prisma.memory.updateMany({ where: { id: { in: plan.replace } }, data: { status: "archived" } })] : []),
    ...plan.add.map((a) => prisma.memory.create({
      data: {
        scope: "repo", scopeKey, text: a.text, category: a.category, source: "auto",
        sourceTaskIds: JSON.stringify([sourceTaskId]), confidence: AUTO_CONFIDENCE,
      },
    })),
  ];
  const results = ops.length ? await prisma.$transaction(ops) : [];
  const added = (results.slice(results.length - plan.add.length) as unknown as { id: string }[]).map((r) => r.id);
  const archived = await enforceCap(scopeKey);
  return { added, merged: plan.merge.map((m) => m.id), archived: [...plan.replace, ...archived] };
}

/** Archives the lowest-value active lessons of a repo beyond the cap. */
export async function enforceCap(scopeKey: string, cap = MAX_ACTIVE_LESSONS): Promise<string[]> {
  const active: MemoryRow[] = await prisma.memory.findMany({ where: { scope: "repo", scopeKey, status: "active" } });
  const ids = planArchival(active.map(toStoredLesson), new Date(), cap);
  if (ids.length) await prisma.memory.updateMany({ where: { id: { in: ids } }, data: { status: "archived" } });
  return ids;
}

// ---------------------------------------------------------------------------
// Service layer: list / add / update / delete (UI, REST, MCP)
// ---------------------------------------------------------------------------

export type MemoryServiceResult<T> =
  | { ok: true; value: T }
  | { ok: false; status: 400 | 404; code: "invalid_request" | "repo_not_found" | "not_found"; message: string };

function fail(status: 400 | 404, code: "invalid_request" | "repo_not_found" | "not_found", message: string): MemoryServiceResult<never> {
  return { ok: false, status, code, message };
}

async function resolveRepo(url: unknown): Promise<MemoryServiceResult<{ repo: SavedRepo; key: string }>> {
  if (typeof url !== "string" || !url.trim()) return fail(400, "invalid_request", "'url' (the saved repository's clone URL) is required.");
  const repo = findSavedRepo(await getSavedRepos(), url);
  if (!repo) return fail(404, "repo_not_found", `No saved repository matches '${url}'. Save it on the Repositories page (or add_repository) first.`);
  return { ok: true, value: { repo, key: repoMemoryKey(repo.url) } };
}

export interface MemoryListResult {
  repo: { url: string; alias: string; memoryEnabled: boolean };
  tokenBudget: number;
  maxActive: number;
  lessons: PublicMemory[];
}

/** A saved repo's lessons, pinned and most confident first. Archived ones only with `includeArchived`. */
export async function listRepoMemory(url: unknown, includeArchived = false): Promise<MemoryServiceResult<MemoryListResult>> {
  const r = await resolveRepo(url);
  if (!r.ok) return r;
  const rows: MemoryRow[] = await prisma.memory.findMany({
    where: { scope: "repo", scopeKey: r.value.key, ...(includeArchived ? {} : { status: "active" }) },
    orderBy: [{ status: "asc" }, { pinned: "desc" }, { confidence: "desc" }, { createdAt: "desc" }],
  });
  return {
    ok: true,
    value: {
      repo: { url: r.value.repo.url, alias: r.value.repo.alias, memoryEnabled: isRepoMemoryEnabled(r.value.repo) },
      tokenBudget: await getMemoryTokenBudget(),
      maxActive: MAX_ACTIVE_LESSONS,
      lessons: rows.map(serializeMemory),
    },
  };
}

interface LessonFields {
  text?: string;
  category?: string;
  pinned?: boolean;
  status?: string;
  confidence?: number;
}

function parseLessonFields(body: Record<string, unknown>, requireText: boolean): MemoryServiceResult<LessonFields> {
  const out: LessonFields = {};
  if (body.text !== undefined || requireText) {
    if (typeof body.text !== "string") return fail(400, "invalid_request", "'text' must be a string.");
    if (body.text.replace(/\s+/g, " ").trim().length > MAX_LESSON_CHARS) {
      return fail(400, "invalid_request", `'text' must be one short sentence, at most ${MAX_LESSON_CHARS} characters.`);
    }
    const text = normalizeLessonText(body.text);
    if (!text) return fail(400, "invalid_request", "'text' can't be empty.");
    out.text = text;
  }
  if (body.category !== undefined) {
    if (!isMemoryCategory(body.category)) return fail(400, "invalid_request", `'category' must be one of: ${MEMORY_CATEGORIES.join(", ")}.`);
    out.category = body.category;
  }
  if (body.pinned !== undefined) {
    if (typeof body.pinned !== "boolean") return fail(400, "invalid_request", "'pinned' must be true or false.");
    out.pinned = body.pinned;
  }
  if (body.status !== undefined) {
    if (body.status !== "active" && body.status !== "archived") return fail(400, "invalid_request", "'status' must be 'active' or 'archived'.");
    out.status = body.status;
  }
  if (body.confidence !== undefined) {
    if (typeof body.confidence !== "number" || !(body.confidence >= 0 && body.confidence <= 1)) {
      return fail(400, "invalid_request", "'confidence' must be a number from 0 to 1.");
    }
    out.confidence = body.confidence;
  }
  return { ok: true, value: out };
}

/** Adds a user-written lesson to a saved repo (source "user", high confidence). */
export async function addRepoMemory(body: Record<string, unknown>): Promise<MemoryServiceResult<PublicMemory>> {
  const r = await resolveRepo(body.url);
  if (!r.ok) return r;
  const f = parseLessonFields(body, true);
  if (!f.ok) return f;
  const row: MemoryRow = await prisma.memory.create({
    data: {
      scope: "repo",
      scopeKey: r.value.key,
      text: f.value.text!,
      category: f.value.category ?? "gotcha",
      source: "user",
      confidence: f.value.confidence ?? USER_CONFIDENCE,
      pinned: f.value.pinned ?? false,
      status: f.value.status ?? "active",
    },
  });
  await enforceCap(r.value.key);
  return { ok: true, value: serializeMemory((await prisma.memory.findUnique({ where: { id: row.id } })) ?? row) };
}

/** Edits a lesson: text, category, pinned, status (archive / restore), confidence. */
export async function updateRepoMemory(id: unknown, body: Record<string, unknown>): Promise<MemoryServiceResult<PublicMemory>> {
  if (typeof id !== "string" || !id) return fail(400, "invalid_request", "'id' is required.");
  const existing: MemoryRow | null = await prisma.memory.findUnique({ where: { id } });
  // User preferences share the table (scope "user"); they're managed by user-preferences-store.ts.
  if (!existing || existing.scope !== "repo") return fail(404, "not_found", `No lesson with id '${id}'.`);
  const f = parseLessonFields(body, false);
  if (!f.ok) return f;
  // An edited lesson is the user's now: an extraction won't replace it.
  const row: MemoryRow = await prisma.memory.update({
    where: { id },
    data: { ...f.value, ...(f.value.text !== undefined && f.value.text !== existing.text && { source: "user" }) },
  });
  if (f.value.status === "active" && existing.status !== "active") await enforceCap(existing.scopeKey);
  return { ok: true, value: serializeMemory(row) };
}

export async function deleteRepoMemory(id: unknown): Promise<MemoryServiceResult<{ id: string }>> {
  if (typeof id !== "string" || !id) return fail(400, "invalid_request", "'id' is required.");
  const existing = await prisma.memory.findUnique({ where: { id } });
  if (!existing || existing.scope !== "repo") return fail(404, "not_found", `No lesson with id '${id}'.`);
  await prisma.memory.delete({ where: { id } });
  return { ok: true, value: { id } };
}

/** Validates and stores the global budget setting (tokens, 0–MAX). */
export async function setMemoryTokenBudget(value: unknown): Promise<MemoryServiceResult<number>> {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  if (!Number.isInteger(n) || n < 0 || n > MAX_MEMORY_TOKEN_BUDGET) {
    return fail(400, "invalid_request", `'tokenBudget' must be a whole number from 0 to ${MAX_MEMORY_TOKEN_BUDGET}.`);
  }
  await prisma.setting.upsert({
    where: { key: MEMORY_TOKEN_BUDGET_SETTING_KEY },
    create: { key: MEMORY_TOKEN_BUDGET_SETTING_KEY, value: String(n) },
    update: { value: String(n) },
  });
  return { ok: true, value: n };
}
