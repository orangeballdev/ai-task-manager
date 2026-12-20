/**
 * Per-repository memory: short, reusable lessons learned from reviews ("always run
 * pnpm lint before committing", "UI uses shadcn, don't add MUI"), injected into later
 * tasks on the same repo under a strict token budget.
 *
 * Pure logic only — no I/O, no model calls — so every rule here is unit-tested
 * (src/lib/__tests__/repo-memory.test.ts). The DB side lives in repo-memory-store.ts,
 * the background extraction (one cheap model call) in repo-memory-runtime.ts.
 * Client-safe: the Repositories page imports the constants.
 *
 * Design for low overhead:
 * - extraction only runs at review moments (see {@link planExtraction}), never per task/log;
 * - its input is capped ({@link buildExtractionInput}), its output is ≤ 3 one-line lessons;
 * - injection is a terse bullet list chosen by keyword scoring (no model call) and never
 *   exceeds the token budget ({@link selectLessons}).
 */

export const MEMORY_SCOPES = ["repo", "user"] as const;
export type MemoryScope = (typeof MEMORY_SCOPES)[number];

export const MEMORY_CATEGORIES = ["build/test", "style", "architecture", "dependencies", "process", "gotcha"] as const;
export type MemoryCategory = (typeof MEMORY_CATEGORIES)[number];

export const MEMORY_STATUSES = ["active", "archived"] as const;
export type MemoryStatus = (typeof MEMORY_STATUSES)[number];

export const MEMORY_SOURCES = ["auto", "user"] as const;
export type MemorySource = (typeof MEMORY_SOURCES)[number];

/** Hard cap on one lesson's length: one short sentence (~40 tokens at most). */
export const MAX_LESSON_CHARS = 160;
/** Lessons extracted per review moment, at most. */
export const MAX_LESSONS_PER_EXTRACTION = 3;
/** Active lessons kept per repo; beyond it the lowest-value ones are archived. */
export const MAX_ACTIVE_LESSONS = 30;
/** Default injection budget (tokens) — Setting `repo_memory_token_budget`. */
export const DEFAULT_MEMORY_TOKEN_BUDGET = 400;
/** Upper bound accepted for the budget setting. */
export const MAX_MEMORY_TOKEN_BUDGET = 4000;
export const MEMORY_TOKEN_BUDGET_SETTING_KEY = "repo_memory_token_budget";

/** Confidence of a freshly extracted lesson; a lesson the user writes starts higher. */
export const AUTO_CONFIDENCE = 0.5;
export const USER_CONFIDENCE = 0.9;
/** Added when an extraction re-discovers an existing lesson (capped at 1). */
export const MERGE_CONFIDENCE_BUMP = 0.15;

/** Similarity (keyword Jaccard) at or above which two lessons count as the same lesson. */
export const DUPLICATE_SIMILARITY = 0.6;
/** Overlap at or above which two lessons with opposite polarity count as contradicting. */
export const CONTRADICTION_SIMILARITY = 0.35;

export const MEMORY_SECTION_HEADER = "### Repo lessons (from past reviews)";

export function isMemoryCategory(v: unknown): v is MemoryCategory {
  return typeof v === "string" && (MEMORY_CATEGORIES as readonly string[]).includes(v);
}

export function normalizeCategory(v: unknown): MemoryCategory {
  if (isMemoryCategory(v)) return v;
  if (typeof v === "string") {
    const s = v.trim().toLowerCase();
    if (/build|test|lint|ci\b|compile/.test(s)) return "build/test";
    if (/style|format|naming|convention/.test(s)) return "style";
    if (/arch|design|structure|pattern/.test(s)) return "architecture";
    if (/dep|package|librar/.test(s)) return "dependencies";
    if (/process|workflow|commit|pr\b|review/.test(s)) return "process";
  }
  return "gotcha";
}

/**
 * One line, collapsed whitespace, no list markers or wrapping quotes, capped at
 * {@link MAX_LESSON_CHARS} (cut on a word boundary). Empty string for nothing usable.
 */
export function normalizeLessonText(raw: unknown): string {
  if (typeof raw !== "string") return "";
  let s = raw.replace(/\s+/g, " ").trim();
  s = s.replace(/^([-*•]|\d+[.)])\s+/, "").replace(/^["'`]+|["'`]+$/g, "").trim();
  if (s.length > MAX_LESSON_CHARS) {
    const cut = s.slice(0, MAX_LESSON_CHARS - 1);
    const space = cut.lastIndexOf(" ");
    s = `${(space > MAX_LESSON_CHARS * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.-]+$/, "")}…`;
  }
  return s;
}

/** Rough token estimate (≈ 4 characters per token), the same rule of thumb used for budgets. */
export function estimateTokens(text: string): number {
  return text ? Math.ceil(text.length / 4) : 0;
}

const STOPWORDS = new Set([
  "a", "an", "the", "and", "or", "of", "to", "in", "on", "for", "with", "is", "are", "be", "it", "its", "this",
  "that", "as", "at", "by", "from", "use", "uses", "using", "always", "before", "after", "when", "any", "all",
  "should", "must", "do", "does", "dont", "don't", "never", "not", "no", "avoid", "instead", "than", "into", "you",
  "your", "we", "our", "only", "also", "so", "if", "then", "via", "per", "each", "every", "new", "add", "make",
]);

/** Content keywords of a text: lower-case words ≥ 3 chars minus stopwords, light plural stemming. */
export function keywords(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of text.toLowerCase().match(/[a-z0-9][a-z0-9_.+/-]*/g) ?? []) {
    const w = raw.replace(/[.,/-]+$/, "");
    if (w.length < 3 || STOPWORDS.has(w)) continue;
    out.add(w.length > 4 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w);
  }
  return out;
}

/** Keyword Jaccard similarity, 0..1. */
export function lessonSimilarity(a: string, b: string): number {
  const ka = keywords(a);
  const kb = keywords(b);
  if (ka.size === 0 || kb.size === 0) return 0;
  let inter = 0;
  for (const w of ka) if (kb.has(w)) inter++;
  return inter / (ka.size + kb.size - inter);
}

const NEGATION = /\b(don'?t|do not|never|avoid|no longer|not|stop|without|instead of)\b/i;

/** Whether a lesson is phrased as a prohibition ("don't add MUI", "never push to main"). */
export function isNegative(text: string): boolean {
  return NEGATION.test(text);
}

/** Two lessons about the same thing that say opposite things. */
export function contradicts(a: string, b: string): boolean {
  return isNegative(a) !== isNegative(b) && lessonSimilarity(a, b) >= CONTRADICTION_SIMILARITY;
}

/**
 * Task-specific details that won't generalise: commit hashes, ids, URLs, issue/PR
 * numbers, line numbers. A lesson carrying one is dropped.
 */
export function isTaskSpecific(text: string): boolean {
  return (
    /\b[0-9a-f]{12,40}\b/i.test(text) || // commit sha / hex id
    /\b[a-z0-9]{20,}\b/i.test(text) || // cuid / uuid-ish token
    /https?:\/\//i.test(text) ||
    /(^|\s)#\d+\b/.test(text) || // issue / PR number
    /\bline \d+\b/i.test(text) ||
    /\bthis (task|pr|ticket|issue|change)\b/i.test(text)
  );
}

// ---------------------------------------------------------------------------
// When to learn
// ---------------------------------------------------------------------------

export type ExtractionTrigger = "changes_requested" | "approved_after_changes" | "fixed_after_failure";

export interface ExtractionEventInput {
  kind: "changes_requested" | "approved" | "completed";
  /** Review feedback (request changes) or the approval note. */
  feedback?: string | null;
  /** How many times changes were requested on this task before this event. */
  changeRequestCount?: number;
  /** Failed/timed-out agent runs since the last success (Task.failedAttempts) before this completion. */
  failedAttempts?: number;
  /** Review-only tickets never ran an agent: nothing to learn from. */
  reviewOnly?: boolean;
  hasRepos: boolean;
}

/**
 * Whether this moment is worth one cheap extraction call, and why. Only three moments
 * qualify: a review requesting changes (with feedback), an approval after changes had been
 * requested, and a run that succeeded after failing. Everything else — plain completions,
 * first-try approvals, log lines — returns null, so ordinary tasks cost nothing.
 */
export function planExtraction(e: ExtractionEventInput): ExtractionTrigger | null {
  if (!e.hasRepos || e.reviewOnly) return null;
  if (e.kind === "changes_requested") return e.feedback?.trim() ? "changes_requested" : null;
  if (e.kind === "approved") return (e.changeRequestCount ?? 0) > 0 ? "approved_after_changes" : null;
  if (e.kind === "completed") return (e.failedAttempts ?? 0) > 0 ? "fixed_after_failure" : null;
  return null;
}

/** Caps for the extraction input, in characters (the whole user message stays under ~600 tokens). */
export const EXTRACTION_INPUT_CAPS = { title: 160, feedback: 1000, summary: 600, diffStat: 400, errors: 500 } as const;

function clip(text: string | null | undefined, max: number): string {
  const s = (text ?? "").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

export interface ExtractionInput {
  trigger: ExtractionTrigger;
  title: string;
  feedback?: string | null;
  prSummary?: string | null;
  diffStat?: string | null;
  errors?: string | null;
}

export const EXTRACTION_SYSTEM_PROMPT = `You extract reusable lessons about a code repository from a code review, so future AI agents working on the same repository avoid repeating mistakes.

Return ONLY a JSON array (no prose, no code fence) of at most ${MAX_LESSONS_PER_EXTRACTION} objects: [{"lesson": "...", "category": "..."}]
- lesson: ONE short imperative sentence (max ${MAX_LESSON_CHARS} characters) that applies to FUTURE tasks on this repo, e.g. "Run pnpm lint before committing." or "UI uses shadcn/ui; don't add MUI."
- category: one of ${MEMORY_CATEGORIES.join(", ")}.
- Skip anything specific to this one task (file names being edited, ids, bug details, wording of this feature). Only keep conventions, commands, tooling, architecture rules and gotchas that generalise.
- If nothing is reusable, return [].`;

/** The capped user message for the extraction call. */
export function buildExtractionInput(i: ExtractionInput): string {
  const why: Record<ExtractionTrigger, string> = {
    changes_requested: "A reviewer requested changes to the agent's work.",
    approved_after_changes: "The work was approved after the reviewer had requested changes.",
    fixed_after_failure: "The agent's earlier run failed; a later run succeeded.",
  };
  const parts = [why[i.trigger], `Task: ${clip(i.title, EXTRACTION_INPUT_CAPS.title)}`];
  const feedback = clip(i.feedback, EXTRACTION_INPUT_CAPS.feedback);
  if (feedback) parts.push(`Reviewer feedback:\n${feedback}`);
  const errors = clip(i.errors, EXTRACTION_INPUT_CAPS.errors);
  if (errors) parts.push(`Errors from the failed run:\n${errors}`);
  const summary = clip(i.prSummary, EXTRACTION_INPUT_CAPS.summary);
  if (summary) parts.push(`Change summary:\n${summary}`);
  const diff = clip(i.diffStat, EXTRACTION_INPUT_CAPS.diffStat);
  if (diff) parts.push(`Diff stat:\n${diff}`);
  return parts.join("\n\n");
}

export interface ExtractedLesson {
  text: string;
  category: MemoryCategory;
}

/**
 * The model's reply → at most {@link MAX_LESSONS_PER_EXTRACTION} clean lessons. Tolerates
 * a code fence or prose around the array; anything unparseable yields []. Task-specific,
 * too-short and duplicate lessons are dropped.
 */
export function parseExtractionReply(raw: string): ExtractedLesson[] {
  const start = raw.indexOf("[");
  const end = raw.lastIndexOf("]");
  if (start === -1 || end <= start) return [];
  let data: unknown;
  try {
    data = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return [];
  }
  if (!Array.isArray(data)) return [];
  const out: ExtractedLesson[] = [];
  for (const item of data) {
    const rec = typeof item === "string" ? { lesson: item } : item && typeof item === "object" ? (item as Record<string, unknown>) : null;
    if (!rec) continue;
    const text = normalizeLessonText(rec.lesson ?? rec.text);
    if (text.length < 12 || isTaskSpecific(text)) continue;
    if (out.some((o) => lessonSimilarity(o.text, text) >= DUPLICATE_SIMILARITY)) continue;
    out.push({ text, category: normalizeCategory(rec.category) });
    if (out.length >= MAX_LESSONS_PER_EXTRACTION) break;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Consolidation
// ---------------------------------------------------------------------------

export interface StoredLesson {
  id: string;
  text: string;
  category: string;
  confidence: number;
  useCount: number;
  pinned: boolean;
  source: string;
  status: string;
  sourceTaskIds: string[];
  createdAt: Date;
  lastUsedAt: Date | null;
}

export interface ConsolidationPlan {
  /** Existing lessons re-discovered: bump confidence + useCount, add the source task. */
  merge: { id: string; confidence: number; useCount: number; sourceTaskIds: string[] }[];
  /** New lessons to insert. */
  add: ExtractedLesson[];
  /** Existing lessons contradicted by a new one (archived, the new one is added). */
  replace: string[];
}

/**
 * De-duplicates candidates against a repo's active lessons. A near-duplicate is merged
 * (confidence + {@link MERGE_CONFIDENCE_BUMP}, useCount + 1) instead of added; a candidate that
 * contradicts an auto lesson replaces it. A lesson the user wrote or pinned is never replaced
 * by an extraction — the candidate is dropped instead, since the user's word wins.
 */
export function planConsolidation(existing: StoredLesson[], candidates: ExtractedLesson[], sourceTaskId: string): ConsolidationPlan {
  const plan: ConsolidationPlan = { merge: [], add: [], replace: [] };
  const active = existing.filter((l) => l.status === "active");
  for (const c of candidates) {
    let best: StoredLesson | null = null;
    let bestScore = 0;
    for (const l of active) {
      const s = lessonSimilarity(l.text, c.text);
      if (s > bestScore) { best = l; bestScore = s; }
    }
    if (best && bestScore >= DUPLICATE_SIMILARITY && !contradicts(best.text, c.text)) {
      const prior = plan.merge.find((m) => m.id === best.id);
      if (prior) continue;
      plan.merge.push({
        id: best.id,
        confidence: Math.min(1, Math.round((best.confidence + MERGE_CONFIDENCE_BUMP) * 100) / 100),
        useCount: best.useCount + 1,
        sourceTaskIds: Array.from(new Set([...best.sourceTaskIds, sourceTaskId])).slice(-10),
      });
      continue;
    }
    const contradicted = active.filter((l) => contradicts(l.text, c.text));
    if (contradicted.some((l) => l.pinned || l.source === "user")) continue;
    for (const l of contradicted) if (!plan.replace.includes(l.id)) plan.replace.push(l.id);
    if (!plan.add.some((a) => lessonSimilarity(a.text, c.text) >= DUPLICATE_SIMILARITY)) plan.add.push(c);
  }
  return plan;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * How much a lesson is worth keeping: confidence, how often it was injected or
 * re-discovered, and how recently it was used. User-written lessons get a bonus.
 */
export function lessonValue(l: Pick<StoredLesson, "confidence" | "useCount" | "lastUsedAt" | "createdAt" | "source">, now: Date): number {
  const last = (l.lastUsedAt ?? l.createdAt).getTime();
  const idleDays = Math.max(0, (now.getTime() - last) / DAY_MS);
  const recency = 1 / (1 + idleDays / 30); // 1 when just used, 0.5 after a month idle
  const usage = Math.min(1, Math.log2(1 + l.useCount) / 5);
  return l.confidence * 0.5 + recency * 0.3 + usage * 0.2 + (l.source === "user" ? 0.25 : 0);
}

/**
 * Ids to archive so at most `cap` lessons stay active. Pinned lessons are never archived
 * (they don't count towards trimming — if they alone exceed the cap, nothing else stays).
 */
export function planArchival(active: StoredLesson[], now: Date, cap = MAX_ACTIVE_LESSONS): string[] {
  const live = active.filter((l) => l.status === "active");
  if (live.length <= cap) return [];
  const unpinned = live.filter((l) => !l.pinned);
  const keepUnpinned = Math.max(0, cap - (live.length - unpinned.length));
  return unpinned
    .map((l) => ({ id: l.id, v: lessonValue(l, now), t: l.createdAt.getTime() }))
    .sort((a, b) => b.v - a.v || b.t - a.t)
    .slice(keepUnpinned)
    .map((x) => x.id);
}

// ---------------------------------------------------------------------------
// Budgeted injection
// ---------------------------------------------------------------------------

/** Task wording → the categories it makes relevant (cheap keyword hints). */
const CATEGORY_HINTS: Record<MemoryCategory, RegExp> = {
  "build/test": /\b(test|tests|testing|build|lint|ci|compile|typecheck|spec|jest|vitest|pytest)\b/i,
  style: /\b(style|format|ui|css|component|naming|refactor|clean)\b/i,
  architecture: /\b(architecture|design|module|api|endpoint|schema|database|db|service|route|page|model)\b/i,
  dependencies: /\b(dependency|dependencies|package|library|install|upgrade|bump|npm|pnpm|yarn|pip)\b/i,
  process: /\b(commit|pr|pull request|branch|release|deploy|changelog|docs?)\b/i,
  gotcha: /$^/, // never hinted — gotchas rank on confidence and keywords alone
};

/** Relevance of a lesson to the task text, 0..1: keyword overlap plus a category hint. */
export function relevanceScore(lesson: Pick<StoredLesson, "text" | "category">, taskKeywords: Set<string>, taskText: string): number {
  const lk = keywords(lesson.text);
  let hits = 0;
  for (const w of lk) if (taskKeywords.has(w)) hits++;
  const overlap = lk.size ? Math.min(1, hits / Math.min(lk.size, 4)) : 0;
  const hint = isMemoryCategory(lesson.category) && CATEGORY_HINTS[lesson.category].test(taskText) ? 0.3 : 0;
  // Build/test and process rules apply to nearly every coding task.
  const always = lesson.category === "build/test" || lesson.category === "process" ? 0.15 : 0;
  return Math.min(1, overlap * 0.6 + hint + always);
}

export interface LessonSelection {
  /** Rendered section ("" when nothing is selected). */
  section: string;
  ids: string[];
  /** Estimated tokens of `section` — always ≤ the budget. */
  tokens: number;
}

export const EMPTY_SELECTION: LessonSelection = { section: "", ids: [], tokens: 0 };

function bullet(text: string): string {
  return `- ${text}`;
}

/**
 * Picks the lessons to inject: pinned ones first (highest confidence first), then the rest
 * by confidence × relevance to the task — until the next one would push the rendered
 * section past `budgetTokens`. Pinned lessons count toward the budget like any other.
 * The header is counted too, so `tokens` (the estimate of the exact text injected) never
 * exceeds the budget; a budget too small for the header and one lesson yields nothing.
 */
export function selectLessons(lessons: StoredLesson[], taskText: string, budgetTokens: number): LessonSelection {
  const budget = Math.floor(budgetTokens);
  const active = lessons.filter((l) => l.status === "active" && l.text.trim());
  if (budget <= 0 || active.length === 0) return EMPTY_SELECTION;
  const taskKeywords = keywords(taskText);
  const score = (l: StoredLesson) => l.confidence * 0.5 + relevanceScore(l, taskKeywords, taskText) * 0.5;
  const ordered = [
    ...active.filter((l) => l.pinned).sort((a, b) => b.confidence - a.confidence),
    ...active
      .filter((l) => !l.pinned)
      .map((l) => ({ l, s: score(l) }))
      .sort((a, b) => b.s - a.s || b.l.confidence - a.l.confidence)
      .map((x) => x.l),
  ];
  const lines: string[] = [];
  const ids: string[] = [];
  const render = (ls: string[]) => `${MEMORY_SECTION_HEADER}\n${ls.join("\n")}\n\n`;
  for (const l of ordered) {
    const next = [...lines, bullet(l.text.trim())];
    if (estimateTokens(render(next)) > budget) continue; // a shorter lesson further down may still fit
    lines.push(bullet(l.text.trim()));
    ids.push(l.id);
  }
  if (lines.length === 0) return EMPTY_SELECTION;
  const section = render(lines);
  return { section, ids, tokens: estimateTokens(section) };
}

/** The global budget setting's stored value → tokens (default when unset/invalid; 0 = off). */
export function parseMemoryBudget(raw: string | null | undefined): number {
  if (raw === null || raw === undefined || raw.trim() === "") return DEFAULT_MEMORY_TOKEN_BUDGET;
  const n = Number(raw.trim());
  if (!Number.isFinite(n) || n < 0) return DEFAULT_MEMORY_TOKEN_BUDGET;
  return Math.min(MAX_MEMORY_TOKEN_BUDGET, Math.floor(n));
}

/** The one system log line recording what was injected (ids only, for transparency). */
export function injectionLogLine(sel: LessonSelection, budget: number): string {
  return `Repo memory: injected ${sel.ids.length} lesson(s), ~${sel.tokens}/${budget} tokens [${sel.ids.join(", ")}]`;
}

/** Stored JSON list of source task ids → array (lenient). */
export function parseIdList(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Measurement
// ---------------------------------------------------------------------------

export interface TaskMemoryFields {
  memoryTokens?: number | null;
  memoryLessonIds?: string | null;
  memoryExtractionInputTokens?: number | null;
  memoryExtractionOutputTokens?: number | null;
  memoryExtractionCost?: number | null;
}

/**
 * A task's repo-memory overhead, apart from its run tokens: what the latest run had injected
 * and what the background extraction calls cost. Null when memory never touched the task.
 */
export function taskMemoryStats(t: TaskMemoryFields) {
  const injectedIds = parseIdList(t.memoryLessonIds);
  const hasExtraction = t.memoryExtractionInputTokens != null || t.memoryExtractionOutputTokens != null;
  if (t.memoryTokens == null && !hasExtraction) return null;
  return {
    injectedTokens: t.memoryTokens ?? 0,
    injectedLessonIds: injectedIds,
    extraction: hasExtraction
      ? {
          inputTokens: t.memoryExtractionInputTokens ?? 0,
          outputTokens: t.memoryExtractionOutputTokens ?? 0,
          estimatedCostUsd: t.memoryExtractionCost != null ? Math.round(t.memoryExtractionCost * 10000) / 10000 : null,
        }
      : null,
  };
}

/** Sums memory overhead over many tasks (get_task_stats). */
export function sumMemoryStats(tasks: TaskMemoryFields[]) {
  let injectedTokens = 0, tasksWithLessons = 0, extractionInput = 0, extractionOutput = 0, extractionCost = 0, extractions = 0;
  for (const t of tasks) {
    if ((t.memoryTokens ?? 0) > 0) { injectedTokens += t.memoryTokens!; tasksWithLessons++; }
    if (t.memoryExtractionInputTokens != null || t.memoryExtractionOutputTokens != null) {
      extractions++;
      extractionInput += t.memoryExtractionInputTokens ?? 0;
      extractionOutput += t.memoryExtractionOutputTokens ?? 0;
      extractionCost += t.memoryExtractionCost ?? 0;
    }
  }
  return {
    injectedTokens,
    tasksWithLessons,
    avgInjectedTokens: tasksWithLessons ? Math.round(injectedTokens / tasksWithLessons) : 0,
    extraction: {
      tasks: extractions,
      inputTokens: extractionInput,
      outputTokens: extractionOutput,
      estimatedCostUsd: Math.round(extractionCost * 10000) / 10000,
    },
  };
}
