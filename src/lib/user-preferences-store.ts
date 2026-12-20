/**
 * User preference memory — the DB side: the per-user profile (Memory rows with scope "user",
 * scopeKey = the user's id, or "local" while sign-in is off), the on/off switch and budget
 * settings, per-task injection bookkeeping, and the service layer shared by Settings →
 * Preferences (/api/preferences), the public /api/v1/preferences and the MCP preference tools
 * (which the in-app assistant uses too). Rules live in the pure src/lib/user-preferences.ts.
 */
import { prisma } from "./db";
import { parseIdList } from "./repo-memory";
import {
  EMPTY_PREFERENCE_SELECTION,
  MAX_PREFERENCES,
  MAX_PREFERENCE_CHARS,
  MAX_PREFERENCE_TOKEN_BUDGET,
  PREFERENCE_CATEGORIES,
  PREFERENCE_TOKEN_BUDGET_SETTING_KEY,
  guessPreferenceCategory,
  isPreferenceCategory,
  normalizePreferenceText,
  parsePreferenceBudget,
  parsePreferencesEnabled,
  planPreferenceCap,
  planPreferenceUpdate,
  preferencesEnabledKey,
  relevantCategories,
  selectPreferences,
  taskOutputKinds,
  userPreferenceKey,
  type ExtractedPreference,
  type PreferenceCategory,
  type PreferenceSelection,
  type StoredPreference,
  type TaskOutputInput,
} from "./user-preferences";

const SCOPE = "user";

interface PrefRow {
  id: string;
  scope: string;
  scopeKey: string;
  text: string;
  category: string;
  source: string;
  sourceTaskIds: string;
  useCount: number;
  status: string;
  createdAt: Date;
  updatedAt: Date;
}

function toStored(r: PrefRow): StoredPreference {
  return { id: r.id, text: r.text, category: r.category, source: r.source, useCount: r.useCount, createdAt: r.createdAt, updatedAt: r.updatedAt };
}

/** A preference as returned to the UI, REST and MCP clients. */
export function serializePreference(r: PrefRow) {
  return {
    id: r.id,
    text: r.text,
    category: r.category,
    source: r.source,
    sourceTaskIds: parseIdList(r.sourceTaskIds),
    timesConfirmed: r.useCount,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  };
}
export type PublicPreference = ReturnType<typeof serializePreference>;

async function profileRows(userKey: string): Promise<PrefRow[]> {
  return prisma.memory.findMany({ where: { scope: SCOPE, scopeKey: userKey, status: "active" } });
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export async function getPreferenceTokenBudget(): Promise<number> {
  const row = await prisma.setting.findUnique({ where: { key: PREFERENCE_TOKEN_BUDGET_SETTING_KEY } });
  return parsePreferenceBudget(row?.value);
}

export async function arePreferencesEnabled(userKey: string): Promise<boolean> {
  const row = await prisma.setting.findUnique({ where: { key: preferencesEnabledKey(userKey) } });
  return parsePreferencesEnabled(row?.value);
}

// ---------------------------------------------------------------------------
// Injection
// ---------------------------------------------------------------------------

export interface TaskForPreferences extends TaskOutputInput {
  id: string;
  /** The task's owner (resolveTaskOwnerId()), null = the local profile. */
  ownerUserId: string | null;
}

/**
 * The "Output preferences" section for a task: the owner's profile, only the categories its
 * outputs need (commit/PR ones only when it pushes / opens a PR), within the budget. Off or
 * a zero budget = nothing, and no query for the profile at all. Never throws.
 */
export async function selectPreferencesForTask(task: TaskForPreferences): Promise<PreferenceSelection & { budget: number }> {
  try {
    const userKey = userPreferenceKey(task.ownerUserId);
    const [budget, enabled] = await Promise.all([getPreferenceTokenBudget(), arePreferencesEnabled(userKey)]);
    if (!enabled || budget <= 0) return { ...EMPTY_PREFERENCE_SELECTION, budget };
    const rows = await profileRows(userKey);
    return { ...selectPreferences(rows.map(toStored), relevantCategories(taskOutputKinds(task)), budget), budget };
  } catch (err) {
    console.error("User preference selection failed (non-fatal):", err);
    return { ...EMPTY_PREFERENCE_SELECTION, budget: 0 };
  }
}

/** The preferences for the in-app assistant's replies (summary, tone, always/never), or "". */
export async function preferencesForChat(userId: string | null): Promise<PreferenceSelection> {
  try {
    const userKey = userPreferenceKey(userId);
    const [budget, enabled] = await Promise.all([getPreferenceTokenBudget(), arePreferencesEnabled(userKey)]);
    if (!enabled || budget <= 0) return EMPTY_PREFERENCE_SELECTION;
    return selectPreferences((await profileRows(userKey)).map(toStored), ["summary", "tone", "general"], budget);
  } catch {
    return EMPTY_PREFERENCE_SELECTION;
  }
}

/** Records what a run injected on the task. The preference rows aren't touched (recency = last confirmed). */
export async function recordPreferenceInjection(taskId: string, sel: PreferenceSelection): Promise<void> {
  await prisma.task.update({
    where: { id: taskId },
    data: { preferenceTokens: sel.tokens, preferenceIds: sel.ids.length ? JSON.stringify(sel.ids) : null },
  });
}

// ---------------------------------------------------------------------------
// Consolidation (after an extraction or a write)
// ---------------------------------------------------------------------------

export interface SaveResult { added: string[]; merged: string[]; removed: string[] }

/** Folds preferences into a profile: merge re-statements, newer overrides conflicting older ones, hard cap. */
export async function savePreferences(userKey: string, candidates: ExtractedPreference[], opts: { source: "auto" | "user"; sourceTaskId?: string | null }): Promise<SaveResult> {
  if (candidates.length === 0) return { added: [], merged: [], removed: [] };
  const existing = await profileRows(userKey);
  const plan = planPreferenceUpdate(existing.map(toStored), candidates);
  const taskIds = opts.sourceTaskId ? [opts.sourceTaskId] : [];
  const byId = new Map(existing.map((r) => [r.id, r]));
  const ops = [
    ...plan.merge.map((m) => prisma.memory.update({
      where: { id: m.id },
      data: {
        text: m.text,
        useCount: m.useCount,
        // A user restating it makes it theirs; an extraction never demotes a user-written one.
        ...(opts.source === "user" && { source: "user" }),
        sourceTaskIds: JSON.stringify(Array.from(new Set([...parseIdList(byId.get(m.id)?.sourceTaskIds), ...taskIds])).slice(-5)),
      },
    })),
    ...(plan.remove.length ? [prisma.memory.deleteMany({ where: { id: { in: plan.remove }, scope: SCOPE } })] : []),
    ...plan.add.map((a) => prisma.memory.create({
      data: { scope: SCOPE, scopeKey: userKey, text: a.text, category: a.category, source: opts.source, sourceTaskIds: JSON.stringify(taskIds), confidence: opts.source === "user" ? 0.9 : 0.6 },
    })),
  ];
  const results = ops.length ? await prisma.$transaction(ops) : [];
  const added = (results.slice(results.length - plan.add.length) as unknown as { id: string }[]).map((r) => r.id);
  return { added, merged: plan.merge.map((m) => m.id), removed: plan.remove };
}

// ---------------------------------------------------------------------------
// Service layer: profile / add / update / delete / settings (UI, REST, MCP, assistant)
// ---------------------------------------------------------------------------

export type PreferenceServiceResult<T> =
  | { ok: true; value: T }
  | { ok: false; status: 400 | 404; code: "invalid_request" | "not_found"; message: string };

function fail(status: 400 | 404, code: "invalid_request" | "not_found", message: string): PreferenceServiceResult<never> {
  return { ok: false, status, code, message };
}

export interface PreferenceProfile {
  /** Whose profile: a user id, or "local" while sign-in is off. */
  user: string;
  enabled: boolean;
  tokenBudget: number;
  maxPreferences: number;
  categories: readonly PreferenceCategory[];
  preferences: PublicPreference[];
}

/** The caller's profile, grouped by category order then newest first. */
export async function getPreferenceProfile(userId: string | null): Promise<PreferenceServiceResult<PreferenceProfile>> {
  const userKey = userPreferenceKey(userId);
  const rows = await profileRows(userKey);
  rows.sort((a, b) => PREFERENCE_CATEGORIES.indexOf(a.category as PreferenceCategory) - PREFERENCE_CATEGORIES.indexOf(b.category as PreferenceCategory) || b.updatedAt.getTime() - a.updatedAt.getTime());
  return {
    ok: true,
    value: {
      user: userKey,
      enabled: await arePreferencesEnabled(userKey),
      tokenBudget: await getPreferenceTokenBudget(),
      maxPreferences: MAX_PREFERENCES,
      categories: PREFERENCE_CATEGORIES,
      preferences: rows.map(serializePreference),
    },
  };
}

function parseFields(body: Record<string, unknown>, requireText: boolean): PreferenceServiceResult<{ text?: string; category?: PreferenceCategory }> {
  const out: { text?: string; category?: PreferenceCategory } = {};
  if (body.text !== undefined || requireText) {
    if (typeof body.text !== "string") return fail(400, "invalid_request", "'text' must be a string.");
    if (body.text.replace(/\s+/g, " ").trim().length > MAX_PREFERENCE_CHARS) {
      return fail(400, "invalid_request", `'text' must be one short sentence, at most ${MAX_PREFERENCE_CHARS} characters.`);
    }
    const text = normalizePreferenceText(body.text);
    if (!text) return fail(400, "invalid_request", "'text' can't be empty.");
    out.text = text;
  }
  if (body.category !== undefined) {
    if (!isPreferenceCategory(body.category)) return fail(400, "invalid_request", `'category' must be one of: ${PREFERENCE_CATEGORIES.join(", ")}.`);
    out.category = body.category;
  }
  return { ok: true, value: out };
}

/**
 * Adds a preference the user stated (Settings page, API, MCP, the assistant). Goes through the
 * same consolidation as learned ones: a re-statement merges, a conflicting older one is
 * replaced, the cap holds. Returns the saved preference and what it replaced.
 */
export async function addUserPreference(userId: string | null, body: Record<string, unknown>): Promise<PreferenceServiceResult<{ preference: PublicPreference; replaced: string[] }>> {
  const f = parseFields(body, true);
  if (!f.ok) return f;
  const userKey = userPreferenceKey(userId);
  const category = f.value.category ?? guessPreferenceCategory(f.value.text!);
  const r = await savePreferences(userKey, [{ text: f.value.text!, category }], { source: "user" });
  const id = r.added[0] ?? r.merged[0];
  const row: PrefRow | null = id ? await prisma.memory.findUnique({ where: { id } }) : null;
  if (!row) return fail(400, "invalid_request", "The preference could not be saved.");
  return { ok: true, value: { preference: serializePreference(row), replaced: r.removed } };
}

async function ownRow(userId: string | null, id: unknown): Promise<PreferenceServiceResult<PrefRow>> {
  if (typeof id !== "string" || !id) return fail(400, "invalid_request", "'id' is required.");
  const row: PrefRow | null = await prisma.memory.findUnique({ where: { id } });
  if (!row || row.scope !== SCOPE || row.scopeKey !== userPreferenceKey(userId)) return fail(404, "not_found", `No preference with id '${id}'.`);
  return { ok: true, value: row };
}

/** Edits a preference's text or category (it becomes the user's own). */
export async function updateUserPreference(userId: string | null, id: unknown, body: Record<string, unknown>): Promise<PreferenceServiceResult<PublicPreference>> {
  const own = await ownRow(userId, id);
  if (!own.ok) return own;
  const f = parseFields(body, false);
  if (!f.ok) return f;
  const row: PrefRow = await prisma.memory.update({ where: { id: own.value.id }, data: { ...f.value, source: "user" } });
  return { ok: true, value: serializePreference(row) };
}

export async function deleteUserPreference(userId: string | null, id: unknown): Promise<PreferenceServiceResult<{ id: string }>> {
  const own = await ownRow(userId, id);
  if (!own.ok) return own;
  await prisma.memory.delete({ where: { id: own.value.id } });
  return { ok: true, value: { id: own.value.id } };
}

/**
 * Profile settings: `enabled` (this user's switch — off = nothing learned, nothing injected)
 * and `tokenBudget` (global, 0–MAX tokens, 0 = inject nothing).
 */
export async function updatePreferenceSettings(userId: string | null, body: Record<string, unknown>): Promise<PreferenceServiceResult<{ enabled: boolean; tokenBudget: number }>> {
  const userKey = userPreferenceKey(userId);
  if (body.enabled !== undefined && typeof body.enabled !== "boolean") return fail(400, "invalid_request", "'enabled' must be true or false.");
  let budget: number | undefined;
  if (body.tokenBudget !== undefined) {
    const n = typeof body.tokenBudget === "number" ? body.tokenBudget : typeof body.tokenBudget === "string" && body.tokenBudget.trim() ? Number(body.tokenBudget) : NaN;
    if (!Number.isInteger(n) || n < 0 || n > MAX_PREFERENCE_TOKEN_BUDGET) {
      return fail(400, "invalid_request", `'tokenBudget' must be a whole number from 0 to ${MAX_PREFERENCE_TOKEN_BUDGET}.`);
    }
    budget = n;
  }
  if (typeof body.enabled === "boolean") {
    const key = preferencesEnabledKey(userKey);
    if (body.enabled) await prisma.setting.deleteMany({ where: { key } });
    else await prisma.setting.upsert({ where: { key }, create: { key, value: "false" }, update: { value: "false" } });
  }
  if (budget !== undefined) {
    await prisma.setting.upsert({
      where: { key: PREFERENCE_TOKEN_BUDGET_SETTING_KEY },
      create: { key: PREFERENCE_TOKEN_BUDGET_SETTING_KEY, value: String(budget) },
      update: { value: String(budget) },
    });
  }
  return { ok: true, value: { enabled: await arePreferencesEnabled(userKey), tokenBudget: await getPreferenceTokenBudget() } };
}

/** Trims a profile to the cap (used by tests and as a safety net). */
export async function enforcePreferenceCap(userKey: string): Promise<string[]> {
  const ids = planPreferenceCap((await profileRows(userKey)).map(toStored));
  if (ids.length) await prisma.memory.deleteMany({ where: { id: { in: ids }, scope: SCOPE } });
  return ids;
}
