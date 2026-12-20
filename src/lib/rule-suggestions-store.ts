/**
 * Rule suggestions — the DB side and service layer shared by the Suggestions page
 * (/api/suggestions), the public /api/v1/suggestions and the MCP suggestion tools. Pure rules
 * live in rule-suggestions.ts; the background trigger and the model call in
 * rule-suggestions-runtime.ts.
 *
 * Cost: recording feedback is keyword maths plus a handful of indexed queries. The drafter (one
 * fast-model call, ≤ ~400 input tokens) runs only when a group crosses the threshold.
 */
import { prisma } from "./db";
import { normalizeScope } from "./git-urls";
import { getSavedRepos } from "./repos";
import { findSavedRepo, updateRepository } from "./repo-service";
import { createSkill, findSkill, listSkills, updateSkill } from "./skills-store";
import { isReadOnlySkill } from "./skills";
import { lessonSimilarity } from "./repo-memory";
import { classifyFeedback, userPreferenceKey } from "./user-preferences";
import { addUserPreference, arePreferencesEnabled } from "./user-preferences-store";
import {
  GROUP_LOOKBACK_DAYS,
  MAX_CANDIDATE_GROUPS,
  MAX_SUGGESTION_THRESHOLD,
  MIN_SUGGESTION_THRESHOLD,
  SKILL_RULES_HEADING,
  SUGGESTIONS_ENABLED_SETTING_KEY,
  SUGGESTION_DESTINATIONS,
  SUGGESTION_THRESHOLD_SETTING_KEY,
  SUGGESTION_VIEWS,
  addKeywordCounts,
  buildDraftInput,
  contextSizeWarning,
  coreKeywords,
  fallbackDraft,
  isSuggestionDestination,
  mergeRuleIntoText,
  newSkillContent,
  normalizeRuleText,
  parseDraftReply,
  parseKeywordCounts,
  parseSnoozeDays,
  parseStringList,
  parseThreshold,
  pickGroup,
  recommendDestination,
  resurfaceAt,
  shouldDraft,
  splitFeedbackItems,
  suggestionView,
  type DraftedRule,
  type GroupSignature,
  type SuggestionDestination,
  type SuggestionView,
} from "./rule-suggestions";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any;

/** The one model call: turns the grouped comments into a rule. Injected so tests can count calls. */
export type Drafter = (
  userMessage: string,
  ctx: { aiProviderId: string | null; useSmartProvider: boolean },
) => Promise<{ text: string; model: string; inputTokens: number; outputTokens: number; cost: number | null } | null>;

export type SuggestionServiceResult<T> =
  | { ok: true; value: T }
  | { ok: false; status: 400 | 404 | 409; code: "invalid_request" | "not_found" | "invalid_state"; message: string };

function fail(status: 400 | 404 | 409, code: "invalid_request" | "not_found" | "invalid_state", message: string): SuggestionServiceResult<never> {
  return { ok: false, status, code, message };
}

interface SuggestionRow {
  id: string;
  status: string;
  keywordCounts: string;
  signalCount: number;
  taskCount: number;
  repoKeys: string;
  rule: string | null;
  title: string | null;
  destination: string | null;
  destinationRepoUrl: string | null;
  destinationSkill: string | null;
  draftModel: string | null;
  draftInputTokens: number | null;
  draftOutputTokens: number | null;
  draftCost: number | null;
  draftedAtCount: number;
  dismissedAtCount: number | null;
  snoozedUntil: Date | null;
  acceptedAt: Date | null;
  appliedTo: string | null;
  createdAt: Date;
  updatedAt: Date;
}

interface SignalRow {
  id: string;
  taskId: string;
  taskTitle: string;
  repoKeys: string;
  text: string;
  keywords: string;
  suggestionId: string | null;
  createdAt: Date;
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export interface SuggestionSettings { enabled: boolean; threshold: number }

export async function getSuggestionSettings(db: Db = prisma): Promise<SuggestionSettings> {
  const rows: { key: string; value: string }[] = await db.setting.findMany({
    where: { key: { in: [SUGGESTIONS_ENABLED_SETTING_KEY, SUGGESTION_THRESHOLD_SETTING_KEY] } },
  });
  const get = (k: string) => rows.find((r) => r.key === k)?.value;
  return { enabled: get(SUGGESTIONS_ENABLED_SETTING_KEY) !== "false", threshold: parseThreshold(get(SUGGESTION_THRESHOLD_SETTING_KEY)) };
}

/** `enabled` (off = nothing recorded or suggested) and `threshold` (distinct tasks, 2–20). */
export async function updateSuggestionSettings(body: Record<string, unknown>, db: Db = prisma): Promise<SuggestionServiceResult<SuggestionSettings>> {
  if (body.enabled !== undefined && typeof body.enabled !== "boolean") return fail(400, "invalid_request", "'enabled' must be a boolean.");
  if (body.threshold !== undefined) {
    const n = body.threshold;
    if (typeof n !== "number" || !Number.isInteger(n) || n < MIN_SUGGESTION_THRESHOLD || n > MAX_SUGGESTION_THRESHOLD) {
      return fail(400, "invalid_request", `'threshold' must be a whole number from ${MIN_SUGGESTION_THRESHOLD} to ${MAX_SUGGESTION_THRESHOLD}.`);
    }
  }
  if (body.enabled === undefined && body.threshold === undefined) return fail(400, "invalid_request", "Pass 'enabled' and/or 'threshold'.");
  if (body.enabled !== undefined) {
    if (body.enabled) await db.setting.deleteMany({ where: { key: SUGGESTIONS_ENABLED_SETTING_KEY } });
    else await db.setting.upsert({ where: { key: SUGGESTIONS_ENABLED_SETTING_KEY }, create: { key: SUGGESTIONS_ENABLED_SETTING_KEY, value: "false" }, update: { value: "false" } });
  }
  if (body.threshold !== undefined) {
    const value = String(body.threshold);
    await db.setting.upsert({ where: { key: SUGGESTION_THRESHOLD_SETTING_KEY }, create: { key: SUGGESTION_THRESHOLD_SETTING_KEY, value }, update: { value } });
  }
  return { ok: true, value: await getSuggestionSettings(db) };
}

// ---------------------------------------------------------------------------
// Recording feedback
// ---------------------------------------------------------------------------

export interface RecordResult {
  signals: number;
  groups: string[];
  drafted: string[];
}

// Recording is serialised in-process so two reviews at once can't both start the same group.
let chain: Promise<unknown> = Promise.resolve();

/**
 * Stores one request-changes comment: splits it into items, gives each a keyword signature,
 * joins it to the most similar group (or starts one) and drafts a suggestion for any group that
 * just crossed the threshold. Only that last step calls a model.
 */
export function recordFeedback(
  taskId: string,
  text: string,
  opts: { drafter: Drafter; now?: Date; db?: Db },
): Promise<RecordResult | null> {
  const run = chain.then(() => recordFeedbackNow(taskId, text, opts));
  chain = run.catch(() => undefined);
  return run;
}

async function recordFeedbackNow(taskId: string, text: string, opts: { drafter: Drafter; now?: Date; db?: Db }): Promise<RecordResult | null> {
  const db = opts.db ?? prisma;
  const now = opts.now ?? new Date();
  const settings = await getSuggestionSettings(db);
  if (!settings.enabled) return null;
  const items = splitFeedbackItems(text);
  if (items.length === 0) return null;
  const task: { id: string; title: string; reviewOnly: boolean; repos: { url: string }[] } | null = await db.task.findUnique({
    where: { id: taskId },
    select: { id: true, title: true, reviewOnly: true, repos: { select: { url: true } } },
  });
  if (!task || task.reviewOnly) return null;
  const repoKeys = [...new Set(task.repos.map((r) => normalizeScope(r.url)))];

  const since = new Date(now.getTime() - GROUP_LOOKBACK_DAYS * 24 * 60 * 60 * 1000);
  const rows: { id: string; keywordCounts: string; signalCount: number }[] = await db.ruleSuggestion.findMany({
    where: { updatedAt: { gte: since } },
    orderBy: { updatedAt: "desc" },
    take: MAX_CANDIDATE_GROUPS,
    select: { id: true, keywordCounts: true, signalCount: true },
  });
  const groups: GroupSignature[] = rows.map((r) => ({ id: r.id, keywordCounts: parseKeywordCounts(r.keywordCounts), signalCount: r.signalCount }));

  const touched = new Set<string>();
  let signals = 0;
  for (const item of items) {
    // One comment counts once per group: a second item on the same topic is skipped.
    const best = pickGroup(item.keywords, groups);
    if (best && touched.has(best)) continue;
    let group = best ? groups.find((g) => g.id === best)! : null;
    if (!group) {
      const created: { id: string } = await db.ruleSuggestion.create({ data: { status: "collecting" }, select: { id: true } });
      group = { id: created.id, keywordCounts: {}, signalCount: 0 };
      groups.push(group);
    }
    await db.feedbackSignal.create({
      data: { taskId, taskTitle: task.title.slice(0, 200), repoKeys: JSON.stringify(repoKeys), text: item.text, keywords: JSON.stringify(item.keywords), suggestionId: group.id, createdAt: now },
    });
    group.keywordCounts = addKeywordCounts(group.keywordCounts, item.keywords);
    group.signalCount += 1;
    touched.add(group.id);
    signals++;
  }

  const drafted: string[] = [];
  for (const id of touched) {
    const g = groups.find((x) => x.id === id)!;
    const members: { taskId: string; repoKeys: string }[] = await db.feedbackSignal.findMany({ where: { suggestionId: id }, select: { taskId: true, repoKeys: true } });
    const taskCount = new Set(members.map((m) => m.taskId)).size;
    const allRepos = [...new Set(members.flatMap((m) => parseStringList(m.repoKeys)))];
    const updated: SuggestionRow = await db.ruleSuggestion.update({
      where: { id },
      data: { keywordCounts: JSON.stringify(g.keywordCounts), signalCount: g.signalCount, taskCount, repoKeys: JSON.stringify(allRepos), updatedAt: now },
    });
    if (shouldDraft(updated, settings.threshold)) {
      await draftSuggestion(updated, { drafter: opts.drafter, task: taskId, db, now });
      drafted.push(id);
    }
  }
  return { signals, groups: [...touched], drafted };
}

/** Drafts the rule (one model call, or the fallback) and turns the group into a pending suggestion. */
async function draftSuggestion(g: SuggestionRow, o: { drafter: Drafter; task: string; db: Db; now: Date }): Promise<void> {
  const { db } = o;
  const members: SignalRow[] = await db.feedbackSignal.findMany({ where: { suggestionId: g.id }, orderBy: { createdAt: "desc" }, take: 20 });
  const comments = members.map((m) => m.text);
  const ctx: { aiProviderId: string | null; useSmartProvider: boolean } | null = await db.task.findUnique({
    where: { id: o.task },
    select: { aiProviderId: true, useSmartProvider: true },
  });

  let draft: DraftedRule | null = null;
  let usage: { model: string; inputTokens: number; outputTokens: number; cost: number | null } | null = null;
  try {
    const reply = await o.drafter(buildDraftInput(comments), { aiProviderId: ctx?.aiProviderId ?? null, useSmartProvider: ctx?.useSmartProvider ?? false });
    if (reply) {
      usage = reply;
      draft = parseDraftReply(reply.text);
    }
  } catch (err) {
    console.error(`Rule suggestion draft for ${g.id} failed; using the most representative comment:`, err);
  }
  if (!draft) draft = fallbackDraft(comments);

  const [saved, skills, prefsOn] = await Promise.all([
    getSavedRepos(db),
    listSkills({}, db),
    arePreferencesEnabled(userPreferenceKey(null)).catch(() => true),
  ]);
  const savedRepos = new Map(saved.map((r) => [normalizeScope(r.url), r.url] as const));
  const styleShare = members.length ? members.filter((m) => classifyFeedback(m.text).style).length / members.length : 0;
  const dest = recommendDestination({
    memberRepoKeys: members.map((m) => parseStringList(m.repoKeys)),
    styleShare,
    howto: draft.howto,
    savedRepos,
    skills,
    core: [...coreKeywords({ keywordCounts: parseKeywordCounts(g.keywordCounts), signalCount: g.signalCount })],
    title: draft.title,
    preferencesEnabled: prefsOn,
  });

  await db.ruleSuggestion.update({
    where: { id: g.id },
    data: {
      status: "pending",
      rule: draft.rule,
      title: draft.title,
      destination: dest.destination,
      destinationRepoUrl: dest.repoUrl,
      destinationSkill: dest.skillName,
      draftModel: usage?.model ?? null,
      draftInputTokens: (g.draftInputTokens ?? 0) + (usage?.inputTokens ?? 0),
      draftOutputTokens: (g.draftOutputTokens ?? 0) + (usage?.outputTokens ?? 0),
      ...(usage?.cost != null && { draftCost: (g.draftCost ?? 0) + usage.cost }),
      draftedAtCount: g.taskCount,
      snoozedUntil: null,
      appliedTo: JSON.stringify({ reason: dest.reason }),
      updatedAt: o.now,
    },
  });
  await db.taskLog.create({
    data: {
      taskId: o.task,
      level: "system",
      content: `Rule suggestion: this feedback has now come up on ${g.taskCount} tasks → suggested a permanent rule (${dest.destination.replace("_", " ")})${usage ? ` (${usage.model}, ${usage.inputTokens + usage.outputTokens} tokens${usage.cost != null ? `, $${usage.cost.toFixed(4)}` : ""})` : ""}. Review it on the Suggestions page.`,
    },
  });
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

function parseApplied(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

/** A suggestion as returned to the UI, REST and MCP clients. */
export function serializeSuggestion(s: SuggestionRow, signals: SignalRow[], now: Date, extra: { contextChars?: number | null } = {}) {
  const applied = parseApplied(s.appliedTo);
  const { reason, ...appliedTo } = applied;
  return {
    id: s.id,
    status: suggestionView(s, now),
    rule: s.rule,
    title: s.title,
    recommended: {
      destination: (s.destination ?? null) as SuggestionDestination | null,
      repoUrl: s.destinationRepoUrl,
      skillName: s.destinationSkill,
      reason: typeof reason === "string" ? reason : null,
      /** For repo_context: the repo's current default-context size (it is sent with every task). */
      ...(s.destination === "repo_context" && extra.contextChars != null && { currentContextChars: extra.contextChars }),
    },
    taskCount: s.taskCount,
    commentCount: s.signalCount,
    repos: parseStringList(s.repoKeys),
    comments: signals.map((c) => ({
      id: c.id,
      text: c.text,
      taskId: c.taskId,
      taskTitle: c.taskTitle,
      taskPath: `/tasks/${c.taskId}`,
      createdAt: c.createdAt.toISOString(),
    })),
    draft: { model: s.draftModel, inputTokens: s.draftInputTokens, outputTokens: s.draftOutputTokens, cost: s.draftCost },
    snoozedUntil: s.snoozedUntil?.toISOString() ?? null,
    dismissedAtCount: s.dismissedAtCount,
    resurfacesAtCount: s.status === "dismissed" && s.dismissedAtCount != null ? resurfaceAt(s.dismissedAtCount) : null,
    acceptedAt: s.acceptedAt?.toISOString() ?? null,
    appliedTo: s.status === "accepted" && Object.keys(appliedTo).length ? appliedTo : null,
    createdAt: s.createdAt.toISOString(),
    updatedAt: s.updatedAt.toISOString(),
  };
}
export type PublicSuggestion = ReturnType<typeof serializeSuggestion>;

const COMMENTS_PER_SUGGESTION = 10;

/** Suggestions in one view (default `pending`), newest first, each with its latest comments. */
export async function listSuggestions(
  query: { status?: unknown; limit?: unknown } = {},
  db: Db = prisma,
  now: Date = new Date(),
): Promise<SuggestionServiceResult<{ settings: SuggestionSettings; suggestions: PublicSuggestion[] }>> {
  const view = (query.status ?? "pending") as SuggestionView;
  if (!(SUGGESTION_VIEWS as readonly string[]).includes(view)) {
    return fail(400, "invalid_request", `'status' must be one of: ${SUGGESTION_VIEWS.join(", ")}.`);
  }
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 50));
  const where =
    view === "all" ? { status: { not: "collecting" } }
      : view === "pending" ? { status: "pending", OR: [{ snoozedUntil: null }, { snoozedUntil: { lte: now } }] }
        : view === "snoozed" ? { status: "pending", snoozedUntil: { gt: now } }
          : { status: view };
  const rows: SuggestionRow[] = await db.ruleSuggestion.findMany({ where, orderBy: { updatedAt: "desc" }, take: limit });
  const out: PublicSuggestion[] = [];
  const saved = rows.some((r) => r.destination === "repo_context") ? await getSavedRepos(db) : [];
  for (const r of rows) {
    const signals: SignalRow[] = await db.feedbackSignal.findMany({ where: { suggestionId: r.id }, orderBy: { createdAt: "desc" }, take: COMMENTS_PER_SUGGESTION });
    const repo = r.destinationRepoUrl ? findSavedRepo(saved, r.destinationRepoUrl) : undefined;
    out.push(serializeSuggestion(r, signals, now, { contextChars: repo ? (repo.defaultContext ?? "").length : null }));
  }
  return { ok: true, value: { settings: await getSuggestionSettings(db), suggestions: out } };
}

/** Pending (not snoozed) suggestions — the nav badge. */
export async function countPendingSuggestions(db: Db = prisma, now: Date = new Date()): Promise<number> {
  try {
    return await db.ruleSuggestion.count({ where: { status: "pending", OR: [{ snoozedUntil: null }, { snoozedUntil: { lte: now } }] } });
  } catch {
    return 0;
  }
}

async function loadSuggestion(id: unknown, db: Db): Promise<SuggestionServiceResult<SuggestionRow>> {
  if (typeof id !== "string" || !id) return fail(400, "invalid_request", "'id' is required.");
  const row: SuggestionRow | null = await db.ruleSuggestion.findUnique({ where: { id } });
  if (!row || row.status === "collecting") return fail(404, "not_found", `No suggestion with id '${id}'.`);
  return { ok: true, value: row };
}

async function serializeOne(id: string, db: Db, now: Date): Promise<PublicSuggestion> {
  const row: SuggestionRow = await db.ruleSuggestion.findUnique({ where: { id } });
  const signals: SignalRow[] = await db.feedbackSignal.findMany({ where: { suggestionId: id }, orderBy: { createdAt: "desc" }, take: COMMENTS_PER_SUGGESTION });
  return serializeSuggestion(row, signals, now);
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

export interface AcceptInput {
  /** The rule text, edited. Defaults to the drafted rule. */
  rule?: unknown;
  destination?: unknown;
  /** For repo_context: the saved repo (defaults to the recommended one). */
  repoUrl?: unknown;
  /** For skill: an existing manual skill to append to, or the new skill's name. */
  skillName?: unknown;
  /** For a new skill: its description (defaults to the rule). */
  skillDescription?: unknown;
}

export interface AcceptResult {
  suggestion: PublicSuggestion;
  applied: {
    destination: SuggestionDestination;
    target: string;
    outcome: "added" | "replaced" | "unchanged" | "created";
    /** Set when the repo's default context passed the size threshold. */
    warning: string | null;
    /** Auto repo-memory lessons archived because the rule now covers them. */
    archivedLessons?: number;
  };
}

/**
 * Accepts a suggestion: writes the (optionally edited) rule to the chosen destination, merged
 * with what's there so nothing is duplicated, and marks the group accepted — it absorbs similar
 * feedback from then on and is never suggested again.
 */
export async function acceptSuggestion(id: unknown, body: AcceptInput, userId: string | null, db: Db = prisma, now: Date = new Date()): Promise<SuggestionServiceResult<AcceptResult>> {
  const loaded = await loadSuggestion(id, db);
  if (!loaded.ok) return loaded;
  const s = loaded.value;
  if (s.status !== "pending") return fail(409, "invalid_state", `This suggestion is ${s.status}; only a pending (or snoozed) one can be accepted.`);

  if (body.rule !== undefined && typeof body.rule !== "string") return fail(400, "invalid_request", "'rule' must be a string.");
  const rule = normalizeRuleText(body.rule ?? s.rule ?? "");
  if (!rule) return fail(400, "invalid_request", "The rule is empty.");
  const destination = body.destination ?? s.destination;
  if (!isSuggestionDestination(destination)) return fail(400, "invalid_request", `'destination' must be one of: ${SUGGESTION_DESTINATIONS.join(", ")}.`);
  for (const k of ["repoUrl", "skillName", "skillDescription"] as const) {
    if (body[k] !== undefined && body[k] !== null && typeof body[k] !== "string") return fail(400, "invalid_request", `'${k}' must be a string.`);
  }

  let applied: AcceptResult["applied"];
  if (destination === "repo_context") {
    const url = (body.repoUrl as string | undefined)?.trim() || s.destinationRepoUrl || "";
    if (!url) return fail(400, "invalid_request", "Pass 'repoUrl' (a saved repository) for destination repo_context.");
    const repo = findSavedRepo(await getSavedRepos(db), url);
    if (!repo) return fail(404, "not_found", `No saved repository matches "${url}". Save it on the Repositories page first, or pick another destination.`);
    const merged = mergeRuleIntoText(repo.defaultContext, rule);
    if (merged.outcome !== "unchanged") {
      const r = await updateRepository({ url: repo.url, defaultContext: merged.text });
      if (!r.ok) return fail(r.status === 409 ? 409 : 400, r.status === 409 ? "invalid_state" : "invalid_request", r.message);
    }
    // Auto lessons in repo memory that say the same thing are now redundant.
    const lessons: { id: string; text: string }[] = await db.memory.findMany({
      where: { scope: "repo", scopeKey: normalizeScope(repo.url), status: "active", source: "auto", pinned: false },
      select: { id: true, text: true },
    });
    const redundant = lessons.filter((l) => lessonSimilarity(l.text, rule) >= 0.6).map((l) => l.id);
    if (redundant.length) await db.memory.updateMany({ where: { id: { in: redundant } }, data: { status: "archived" } });
    applied = { destination, target: repo.url, outcome: merged.outcome, warning: contextSizeWarning(merged.text), archivedLessons: redundant.length };
  } else if (destination === "skill") {
    const name = (body.skillName as string | undefined)?.trim() || s.destinationSkill || "";
    if (!name) return fail(400, "invalid_request", "Pass 'skillName' for destination skill.");
    const existing = await findSkill(name, db);
    if (existing) {
      if (isReadOnlySkill(existing)) {
        return fail(409, "invalid_state", `The skill "${existing.name}" is synced from Git and read-only. Pick a new skill name, or add the rule to its repository.`);
      }
      const merged = mergeRuleIntoText(existing.content, rule, SKILL_RULES_HEADING);
      if (merged.outcome !== "unchanged") {
        const r = await updateSkill(existing.id, { content: merged.text.endsWith("\n") ? merged.text : `${merged.text}\n` }, db);
        if (!r.ok) return fail(400, "invalid_request", r.error);
      }
      applied = { destination, target: existing.name, outcome: merged.outcome, warning: null };
    } else {
      const description = (body.skillDescription as string | undefined)?.trim() || rule;
      const r = await createSkill({ name, description, content: newSkillContent(s.title ?? name, rule) }, db);
      if (!r.ok) return fail(r.status === 409 ? 409 : 400, r.status === 409 ? "invalid_state" : "invalid_request", r.error);
      applied = { destination, target: r.value.name, outcome: "created", warning: null };
    }
  } else {
    const r = await addUserPreference(userId, { text: rule });
    if (!r.ok) return fail(400, "invalid_request", r.message);
    applied = { destination, target: userPreferenceKey(userId), outcome: "added", warning: null };
  }

  await db.ruleSuggestion.update({
    where: { id: s.id },
    data: {
      status: "accepted",
      rule,
      destination,
      destinationRepoUrl: destination === "repo_context" ? applied.target : s.destinationRepoUrl,
      destinationSkill: destination === "skill" ? applied.target : s.destinationSkill,
      acceptedAt: now,
      snoozedUntil: null,
      appliedTo: JSON.stringify({ destination, target: applied.target, outcome: applied.outcome }),
    },
  });
  return { ok: true, value: { suggestion: await serializeOne(s.id, db, now), applied } };
}

/**
 * Dismisses a suggestion. The group keeps absorbing similar feedback (so it doesn't start over
 * as a new group) but is only suggested again once it grows a lot ({@link resurfaceAt}).
 */
export async function dismissSuggestion(id: unknown, db: Db = prisma, now: Date = new Date()): Promise<SuggestionServiceResult<PublicSuggestion>> {
  const loaded = await loadSuggestion(id, db);
  if (!loaded.ok) return loaded;
  const s = loaded.value;
  if (s.status !== "pending") return fail(409, "invalid_state", `This suggestion is ${s.status}; only a pending (or snoozed) one can be dismissed.`);
  await db.ruleSuggestion.update({ where: { id: s.id }, data: { status: "dismissed", dismissedAtCount: s.taskCount, snoozedUntil: null } });
  return { ok: true, value: await serializeOne(s.id, db, now) };
}

/** Hides a pending suggestion for `days` (default 7, 1–90); it comes back on its own. */
export async function snoozeSuggestion(id: unknown, body: { days?: unknown }, db: Db = prisma, now: Date = new Date()): Promise<SuggestionServiceResult<PublicSuggestion>> {
  const loaded = await loadSuggestion(id, db);
  if (!loaded.ok) return loaded;
  const s = loaded.value;
  if (s.status !== "pending") return fail(409, "invalid_state", `This suggestion is ${s.status}; only a pending one can be snoozed.`);
  const days = parseSnoozeDays(body.days);
  await db.ruleSuggestion.update({ where: { id: s.id }, data: { snoozedUntil: new Date(now.getTime() + days * 24 * 60 * 60 * 1000) } });
  return { ok: true, value: await serializeOne(s.id, db, now) };
}

export const SUGGESTION_ACTIONS = ["accept", "dismiss", "snooze"] as const;

/** One action by name — the `/suggestions/{id}/{action}` routes (UI and /api/v1) share it. */
export async function runSuggestionAction(id: string, action: string, body: Record<string, unknown>, userId: string | null): Promise<SuggestionServiceResult<unknown>> {
  if (action === "accept") return acceptSuggestion(id, body, userId);
  if (action === "dismiss") return dismissSuggestion(id);
  if (action === "snooze") return snoozeSuggestion(id, body);
  return fail(404, "not_found", `Unknown action '${action}' — use one of: ${SUGGESTION_ACTIONS.join(", ")}.`);
}
