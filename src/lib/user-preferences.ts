/**
 * User preference memory: how *this user* likes the agent's outputs written — commit
 * messages, PR titles/bodies, final summaries, tone, things to always/never include.
 * Style only; code and repo facts belong in repo memory (src/lib/repo-memory.ts).
 *
 * Stored as `Memory` rows with scope "user" (one compact profile per user, see
 * user-preferences-store.ts). Pure logic only — no I/O, no model calls — so every rule
 * is unit-tested (src/lib/__tests__/user-preferences.test.ts). Client-safe: the
 * Settings → Preferences page imports the constants.
 *
 * Low overhead by design:
 * - a signal is only acted on when it is about style ({@link classifyFeedback}, a regex pass
 *   with no model call), so ordinary code feedback costs nothing;
 * - extraction input is the style sentences only, capped ({@link buildPreferenceExtractionInput});
 * - the profile is a hard-capped set ({@link MAX_PREFERENCES}) where newer preferences replace
 *   older ones on the same topic ({@link planPreferenceUpdate}) — never a growing history;
 * - injection renders only the categories relevant to the task's outputs and never exceeds
 *   the token budget, ~200 by default ({@link selectPreferences}).
 */
import { estimateTokens, isNegative, isTaskSpecific, lessonSimilarity, parseIdList } from "./repo-memory";

export const PREFERENCE_CATEGORIES = ["commit", "pr", "summary", "tone", "general"] as const;
export type PreferenceCategory = (typeof PREFERENCE_CATEGORIES)[number];

export const PREFERENCE_CATEGORY_LABELS: Record<PreferenceCategory, string> = {
  commit: "Commit messages",
  pr: "Pull requests",
  summary: "Final summary",
  tone: "Tone",
  general: "Always / never",
};

/** Hard cap on the profile: active preferences per user. */
export const MAX_PREFERENCES = 15;
/** One preference: one short sentence. */
export const MAX_PREFERENCE_CHARS = 140;
/** Preferences extracted per signal, at most. */
export const MAX_PREFERENCES_PER_EXTRACTION = 3;
/** Default injection budget (tokens) — Setting `user_preferences_token_budget`. */
export const DEFAULT_PREFERENCE_TOKEN_BUDGET = 200;
export const MAX_PREFERENCE_TOKEN_BUDGET = 1000;
export const PREFERENCE_TOKEN_BUDGET_SETTING_KEY = "user_preferences_token_budget";
/** Per-user on/off switch: `user_preferences_enabled:<userKey>`, only "false" is stored. */
export const PREFERENCES_ENABLED_SETTING_PREFIX = "user_preferences_enabled:";
/** The profile used when nobody is signed in (sign-in off) or a task has no owner. */
export const LOCAL_USER_KEY = "local";

export const PREFERENCE_SECTION_HEADER = "### Output preferences (the user's style — follow them)";

/** Similarity at or above which two preferences say the same thing (merged, newer wording kept). */
export const PREFERENCE_DUPLICATE_SIMILARITY = 0.5;
/** Overlap at or above which two opposite-polarity preferences conflict. */
export const PREFERENCE_CONTRADICTION_SIMILARITY = 0.3;

export function isPreferenceCategory(v: unknown): v is PreferenceCategory {
  return typeof v === "string" && (PREFERENCE_CATEGORIES as readonly string[]).includes(v);
}

/** The profile a user id belongs to (`null` = sign-in off / no owner → the shared local profile). */
export function userPreferenceKey(userId: string | null | undefined): string {
  return userId?.trim() || LOCAL_USER_KEY;
}

export function preferencesEnabledKey(userKey: string): string {
  return `${PREFERENCES_ENABLED_SETTING_PREFIX}${userKey}`;
}

/** On unless switched off. */
export function parsePreferencesEnabled(raw: string | null | undefined): boolean {
  return raw?.trim().toLowerCase() !== "false";
}

/** The budget setting's stored value → tokens (default when unset/invalid; 0 = inject nothing). */
export function parsePreferenceBudget(raw: string | null | undefined): number {
  if (raw === null || raw === undefined || raw.trim() === "") return DEFAULT_PREFERENCE_TOKEN_BUDGET;
  const n = Number(raw.trim());
  if (!Number.isFinite(n) || n < 0) return DEFAULT_PREFERENCE_TOKEN_BUDGET;
  return Math.min(MAX_PREFERENCE_TOKEN_BUDGET, Math.floor(n));
}

/** One line, no list marker or quotes, capped at {@link MAX_PREFERENCE_CHARS}. "" when unusable. */
export function normalizePreferenceText(raw: unknown): string {
  if (typeof raw !== "string") return "";
  let s = raw.replace(/\s+/g, " ").trim();
  s = s.replace(/^([-*•]|\d+[.)])\s+/, "").replace(/^["'`]+|["'`]+$/g, "").trim();
  if (s.length > MAX_PREFERENCE_CHARS) {
    const cut = s.slice(0, MAX_PREFERENCE_CHARS - 1);
    const space = cut.lastIndexOf(" ");
    s = `${(space > MAX_PREFERENCE_CHARS * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.-]+$/, "")}…`;
  }
  return s;
}

// ---------------------------------------------------------------------------
// Style vs non-style
// ---------------------------------------------------------------------------

/** The agent's outputs a style preference can be about. */
const OUTPUT_NOUN = /\b(commit(s|ted)?( messages?| msgs?| titles?| subjects?)?|conventional commits?|pr|prs|pull requests?|merge requests?|mr|(pr|pull request|mr) (titles?|descriptions?|body|bodies)|summary|summaries|final (message|report|reply|answer)|write-?ups?|recap|test plan|changelog entry|release notes|responses?|replies|answers?|your (message|messages|output))\b/i;
/** Words that make a sentence about how something is written. */
const STYLE_WORD = /\b(short(er)?|brief(er)?|concise|terse|long(er)?|detailed|verbose|wordy|length|lines?|words|sentences?|characters|chars|bullets?|bullet points?|lists?|headings?|headers?|sections?|markdown|tables?|prose|paragraphs?|format(ted|ting)?|structure[ds]?|templates?|tense|imperative|past tense|present tense|capitali[sz](e|ed|ation)|lower ?case|upper ?case|prefix(es|ed)?|scope|emoji|emojis|tone|formal|informal|casual|friendly|style|wording|phrasing|spelling|british|american|include|including|mention|omit|leave out|link|links|co-authored|sign-?off|footer|title|subject line)\b/i;
/** Tone words that are about style even without naming an output. */
const TONE_WORD = /\b(conventional commits?|gitmoji|imperative mood|tone|verbose|wordy|waffle|waffling|rambling|emoji|emojis|jargon|formal|informal|casual|chatty|terse|concise|more succinct|less verbose|too long|too short|british spelling|american spelling)\b/i;
/**
 * Code-ish sentences are repo/code feedback even when they share a word ("this function is
 * too long", "add a test for the parser"). File names, identifiers and code nouns.
 */
const CODE_NOUN = /\b(function|method|class|variable|component|module|endpoint|query|schema|migration|tests?(?! plans?)|test cases?|spec|bug|crash|error|exception|null|undefined|type ?error|lint(er|ing)?|refactor|import|dependency|package|build|css|api|route|handler|loop|regex)\b|`[^`]+`|\b[\w-]+\.(ts|tsx|js|jsx|py|go|rs|rb|java|json|ya?ml|css|scss|html|sql|sh)\b/i;

/** Splits feedback into sentences / lines. */
function sentences(text: string): string[] {
  return text
    .split(/\n+|(?<=[.!?])\s+/)
    .map((s) => s.replace(/^\s*([-*•]|\d+[.)])\s+/, "").trim())
    .filter((s) => s.length >= 4);
}

/** Whether one sentence is about the style of the agent's outputs (not about the code). */
export function isStyleSentence(s: string): boolean {
  const output = OUTPUT_NOUN.test(s);
  // "summary of the parser function" names an output but is about code; an output noun only
  // wins over a code noun when the sentence also talks about how it's written.
  if (output && STYLE_WORD.test(s)) {
    if (!CODE_NOUN.test(s)) return true;
    // Code word present: still style if it's about the commit/PR/summary text itself
    // ("don't mention the migration in the PR title" is borderline; keep it out).
    return /\b(commit messages?|pr (title|description|body)|pull request (title|description|body)|summar(y|ies))\b/i.test(s) && !/`[^`]+`|\.\w{2,4}\b/.test(s);
  }
  if (TONE_WORD.test(s) && !CODE_NOUN.test(s)) return true;
  return false;
}

/** Caps for the extraction input (characters). The whole user message stays under ~250 tokens. */
export const PREFERENCE_INPUT_CAPS = { styleText: 700, before: 200, after: 300 } as const;

export interface FeedbackClassification {
  /** Whether any of the text is about style — when false, no extraction runs at all. */
  style: boolean;
  /** Only the style sentences, joined and capped at {@link PREFERENCE_INPUT_CAPS}.styleText. */
  styleText: string;
}

/**
 * Style vs non-style: keeps only the sentences about how outputs are written. Code feedback
 * ("the parser drops the last row", "add a test for X") yields `style: false`, so it costs
 * nothing (that's repo memory's job).
 */
export function classifyFeedback(text: string | null | undefined): FeedbackClassification {
  const kept = sentences(text ?? "").filter(isStyleSentence);
  if (kept.length === 0) return { style: false, styleText: "" };
  return { style: true, styleText: clip(kept.join("\n"), PREFERENCE_INPUT_CAPS.styleText) };
}

const STANDING_RULE = /\b(always|never|from now on|going forward|in (the )?future|every time|each time|by default|in general|generally|i (prefer|like|want|hate|dislike|don'?t like)|please (always|never|don'?t|stop|keep)|stop (adding|writing|using|including)|don'?t ever|make sure (you|to) always)/i;

/**
 * An explicit standing preference stated in chat or a task message ("always keep summaries
 * short", "from now on use conventional commits"). Needs both a standing-rule phrase and a
 * style sentence — a one-off instruction about this task's code doesn't qualify.
 */
export function isExplicitPreferenceStatement(text: string | null | undefined): boolean {
  const t = text ?? "";
  if (!STANDING_RULE.test(t)) return false;
  return sentences(t).some((s) => STANDING_RULE.test(s) && isStyleSentence(s));
}

// ---------------------------------------------------------------------------
// Extraction (one cheap call per style signal)
// ---------------------------------------------------------------------------

export type PreferenceSignal =
  | { kind: "review_feedback"; text: string }
  | { kind: "chat_statement"; text: string }
  | { kind: "output_edit"; what: "pr_title" | "pr_body"; before: string; after: string };

function clip(text: string | null | undefined, max: number): string {
  const s = (text ?? "").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/**
 * The style part of a signal, or null when there's nothing style-related to learn from
 * (the gate that keeps non-style signals free). An edit to a PR title/body the agent wrote
 * is always a style signal.
 */
export function styleInputOf(signal: PreferenceSignal): string | null {
  if (signal.kind === "output_edit") {
    const before = signal.before.trim();
    const after = signal.after.trim();
    if (!after || before === after) return null;
    return signal.what;
  }
  const c = classifyFeedback(signal.text);
  return c.style ? c.styleText : null;
}

export const PREFERENCE_EXTRACTION_SYSTEM_PROMPT = `You extract a user's standing STYLE preferences for how an AI agent should write its outputs: commit messages, pull request titles and descriptions, final summaries, tone, and things to always or never include.

Return ONLY a JSON array (no prose, no code fence) of at most ${MAX_PREFERENCES_PER_EXTRACTION} objects: [{"preference": "...", "category": "..."}]
- preference: ONE short imperative sentence (max ${MAX_PREFERENCE_CHARS} characters) that applies to ALL future tasks, e.g. "Use Conventional Commits (feat:, fix:) in the imperative mood." or "Keep the final summary under 5 bullet points."
- category: one of ${PREFERENCE_CATEGORIES.join(", ")} (commit = commit messages, pr = PR title/body, summary = the final summary/report, tone = voice and wording, general = things to always/never include).
- Only style and format. Skip code, bugs, tests, tooling and anything about one repository or this task's content.
- If there's no standing style preference, return [].`;

/** The capped user message for one extraction. */
export function buildPreferenceExtractionInput(signal: PreferenceSignal, taskTitle?: string | null): string | null {
  const style = styleInputOf(signal);
  if (style === null) return null;
  const parts: string[] = [];
  if (signal.kind === "review_feedback") parts.push("A reviewer gave this feedback on the agent's work (only the parts about style are shown):", style);
  else if (signal.kind === "chat_statement") parts.push("The user said this in chat:", style);
  else {
    const label = signal.what === "pr_title" ? "pull request title" : "pull request description";
    parts.push(
      `The user edited the ${label} the agent wrote. Infer their style preference from the difference.`,
      `Before:\n${clip(signal.before, PREFERENCE_INPUT_CAPS.before)}`,
      `After:\n${clip(signal.after, PREFERENCE_INPUT_CAPS.after)}`,
    );
  }
  if (taskTitle) parts.push(`(Task: ${clip(taskTitle, 100)})`);
  return parts.join("\n\n");
}

export interface ExtractedPreference {
  text: string;
  category: PreferenceCategory;
}

/** Category of a free-text preference, from its wording (used when the model's label is off). */
export function guessPreferenceCategory(text: string): PreferenceCategory {
  if (/\bcommits?\b/i.test(text)) return "commit";
  if (/\b(pr|prs|pull requests?|merge requests?|mr)\b/i.test(text)) return "pr";
  if (/\b(summar(y|ies)|final (message|report|reply)|write-?up|recap|report)\b/i.test(text)) return "summary";
  if (/\b(always|never|include|omit|mention|don'?t add)\b/i.test(text)) return "general";
  return "tone";
}

/**
 * The model's reply → at most {@link MAX_PREFERENCES_PER_EXTRACTION} clean preferences.
 * Tolerant of fences/prose; anything unparseable yields []. Task-specific items and
 * anything that doesn't read as a style preference (a code fact slipping through) are dropped.
 */
export function parsePreferenceReply(raw: string): ExtractedPreference[] {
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
  const out: ExtractedPreference[] = [];
  for (const item of data) {
    const rec = typeof item === "string" ? { preference: item } : item && typeof item === "object" ? (item as Record<string, unknown>) : null;
    if (!rec) continue;
    const text = normalizePreferenceText(rec.preference ?? rec.text);
    if (text.length < 8 || isTaskSpecific(text)) continue;
    if (!isStyleSentence(text) && !isPreferenceCategory(rec.category)) continue;
    if (CODE_NOUN.test(text) && !OUTPUT_NOUN.test(text)) continue;
    if (out.some((o) => lessonSimilarity(o.text, text) >= PREFERENCE_DUPLICATE_SIMILARITY)) continue;
    out.push({ text, category: isPreferenceCategory(rec.category) ? rec.category : guessPreferenceCategory(text) });
    if (out.length >= MAX_PREFERENCES_PER_EXTRACTION) break;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Consolidation: merge, newer overrides older, hard cap
// ---------------------------------------------------------------------------

/**
 * Exclusive topics: two preferences in the same category on one of these can't both hold
 * ("keep summaries short" vs "write detailed summaries"), so the newer one replaces the older.
 */
const EXCLUSIVE_TOPICS: { id: string; re: RegExp }[] = [
  { id: "length", re: /\b(short(er)?|brief|concise|terse|succinct|long(er)?|detailed|verbose|length|lines?|words|sentences|characters|chars|under \d+|at most \d+|max(imum)? \d+|\d+ (bullets?|lines?|words|sentences))\b/i },
  { id: "convention", re: /\b(conventional commits?|commit (types?|prefix(es)?)|feat:|fix:|gitmoji|ticket (id|number) prefix)\b/i },
  { id: "tense", re: /\b(tense|imperative|past|present)\b/i },
  { id: "tone", re: /\b(tone|formal|informal|casual|friendly|professional|playful|neutral|chatty|direct)\b/i },
  { id: "emoji", re: /\bemojis?\b/i },
  { id: "spelling", re: /\b(british|american|us|uk) (english|spelling)\b/i },
];

/** The exclusive topics a preference is about. */
export function preferenceTopics(text: string): string[] {
  return EXCLUSIVE_TOPICS.filter((t) => t.re.test(text)).map((t) => t.id);
}

export interface StoredPreference {
  id: string;
  text: string;
  category: string;
  source: string;
  useCount: number;
  createdAt: Date;
  updatedAt: Date;
}

/** Whether a newer preference supersedes an existing one (same thing, or conflicting). */
export function supersedes(existing: Pick<StoredPreference, "text" | "category">, next: ExtractedPreference): "duplicate" | "conflict" | null {
  if (existing.category !== next.category) return null;
  const sim = lessonSimilarity(existing.text, next.text);
  const opposite = isNegative(existing.text) !== isNegative(next.text);
  if (sim >= PREFERENCE_DUPLICATE_SIMILARITY && !opposite) return "duplicate";
  if (opposite && sim >= PREFERENCE_CONTRADICTION_SIMILARITY) return "conflict";
  const a = preferenceTopics(existing.text);
  const b = preferenceTopics(next.text);
  if (a.some((t) => b.includes(t))) return "conflict";
  return null;
}

export interface PreferenceUpdatePlan {
  /** Existing preferences re-stated: the newer wording is kept, useCount + 1. */
  merge: { id: string; text: string; useCount: number }[];
  /** New preferences to insert. */
  add: ExtractedPreference[];
  /** Existing preferences overridden by a newer conflicting one, or trimmed by the cap (deleted). */
  remove: string[];
}

/**
 * Folds new preferences into a profile. A re-statement merges into the existing row (newer
 * wording wins); a conflicting one (same category and topic, or opposite polarity) replaces
 * the older one — newest always wins, whoever wrote the older one. Then the profile is
 * trimmed to `cap`: the least recently confirmed auto-learned preferences go first, then
 * the user's own. Nothing is archived — the profile stays small instead of growing a history.
 */
export function planPreferenceUpdate(existing: StoredPreference[], candidates: ExtractedPreference[], cap = MAX_PREFERENCES): PreferenceUpdatePlan {
  const plan: PreferenceUpdatePlan = { merge: [], add: [], remove: [] };
  let live = [...existing];
  for (const c of candidates) {
    const dup = live.find((p) => supersedes(p, c) === "duplicate");
    if (dup) {
      const prior = plan.merge.find((m) => m.id === dup.id);
      if (prior) prior.text = c.text;
      else plan.merge.push({ id: dup.id, text: c.text, useCount: dup.useCount + 1 });
      continue;
    }
    const conflicting = live.filter((p) => supersedes(p, c) === "conflict");
    for (const p of conflicting) if (!plan.remove.includes(p.id)) plan.remove.push(p.id);
    live = live.filter((p) => !conflicting.includes(p));
    // Earlier candidates in this same batch: the later one wins too.
    const earlier = plan.add.findIndex((a) => supersedes(a, c) !== null);
    if (earlier !== -1) plan.add.splice(earlier, 1);
    plan.add.push(c);
  }
  const keptCount = live.length + plan.add.length;
  if (keptCount > cap) {
    const merged = new Set(plan.merge.map((m) => m.id));
    // Oldest-confirmed first; auto before user; a just-merged one counts as confirmed now.
    const trimOrder = live
      .filter((p) => !merged.has(p.id))
      .sort((a, b) => (a.source === "user" ? 1 : 0) - (b.source === "user" ? 1 : 0) || a.updatedAt.getTime() - b.updatedAt.getTime());
    let over = keptCount - cap;
    for (const p of trimOrder) {
      if (over <= 0) break;
      plan.remove.push(p.id);
      over--;
    }
    // Still over (more new ones than the cap allows): keep the newest candidates.
    if (over > 0) plan.add.splice(0, over);
  }
  return plan;
}

/** Ids to delete so a profile holds at most `cap` preferences (oldest auto ones first). */
export function planPreferenceCap(existing: StoredPreference[], cap = MAX_PREFERENCES): string[] {
  return planPreferenceUpdate(existing, [], cap).remove;
}

// ---------------------------------------------------------------------------
// Injection: only the relevant categories, within the budget
// ---------------------------------------------------------------------------

export interface TaskOutputKinds {
  /** The agent commits and the worker pushes (a coding task on a repo). */
  commits: boolean;
  /** A PR is opened for the work. */
  pr: boolean;
}

export interface TaskOutputInput {
  hasRepos: boolean;
  outputType?: string | null;
  createPR?: boolean | null;
  reviewOnly?: boolean | null;
  /** Read-only runs (PR-review webhooks) commit nothing. */
  readOnly?: boolean;
}

/** What the task will produce, so only the relevant preferences are injected. */
export function taskOutputKinds(t: TaskOutputInput): TaskOutputKinds {
  const pushes = t.hasRepos && !t.reviewOnly && !t.readOnly && (t.outputType ?? "repository") === "repository";
  return { commits: pushes, pr: pushes && !!t.createPR };
}

/** The categories that apply to a task's outputs. Summary, tone and always/never apply to every run. */
export function relevantCategories(kinds: TaskOutputKinds): PreferenceCategory[] {
  return [...(kinds.commits ? (["commit"] as const) : []), ...(kinds.pr ? (["pr"] as const) : []), "summary", "tone", "general"];
}

export interface PreferenceSelection {
  section: string;
  ids: string[];
  /** Estimated tokens of `section` — always ≤ the budget. */
  tokens: number;
}

export const EMPTY_PREFERENCE_SELECTION: PreferenceSelection = { section: "", ids: [], tokens: 0 };

/**
 * The preferences to inject: only categories in `categories`, the output-specific ones
 * (commit, pr) first since that's what the task produces, newest first within a category,
 * until the next one would push the rendered section (header included) past the budget.
 */
export function selectPreferences(prefs: StoredPreference[], categories: readonly PreferenceCategory[], budgetTokens: number): PreferenceSelection {
  const budget = Math.floor(budgetTokens);
  if (budget <= 0 || categories.length === 0) return EMPTY_PREFERENCE_SELECTION;
  const wanted = prefs.filter((p) => p.text.trim() && isPreferenceCategory(p.category) && categories.includes(p.category));
  if (wanted.length === 0) return EMPTY_PREFERENCE_SELECTION;
  const ordered = [...wanted].sort(
    (a, b) => categories.indexOf(a.category as PreferenceCategory) - categories.indexOf(b.category as PreferenceCategory) || b.updatedAt.getTime() - a.updatedAt.getTime(),
  );
  const render = (ps: StoredPreference[]) => {
    // Group by category in display order, one line per preference.
    const lines = ps.map((p) => `- ${PREFERENCE_CATEGORY_LABELS[p.category as PreferenceCategory]}: ${p.text.trim()}`);
    // The worker opens the PR; with PR preferences it takes the title from the agent's final
    // message (extractPrTitle()), and the message itself becomes the PR's Result section.
    if (ps.some((p) => p.category === "pr")) lines.push(PR_TITLE_INSTRUCTION);
    return `${PREFERENCE_SECTION_HEADER}\n${lines.join("\n")}\n\n`;
  };
  const chosen: StoredPreference[] = [];
  for (const p of ordered) {
    if (estimateTokens(render([...chosen, p])) > budget) continue;
    chosen.push(p);
  }
  if (chosen.length === 0) return EMPTY_PREFERENCE_SELECTION;
  const section = render(chosen);
  return { section, ids: chosen.map((p) => p.id), tokens: estimateTokens(section) };
}

/** Added (within the budget) when PR preferences are injected: how the agent's PR title reaches the PR. */
export const PR_TITLE_INSTRUCTION = "- The PR is opened from your final message (it becomes the PR's Result section): start it with a line `PR title: <title>` written to these preferences.";

/** The `PR title:` line of the agent's final message, or null. One line, ≤ 120 chars. */
export function extractPrTitle(message: string | null | undefined): string | null {
  const m = (message ?? "").match(/^[ \t>*_]*PR title:[*_]*[ \t]*(.+)$/im);
  const title = m?.[1]?.replace(/^[`"'*_]+|[`"'*_]+$/g, "").trim();
  return title ? title.slice(0, 120) : null;
}

/** The final message without its `PR title:` line (for the PR body). */
export function stripPrTitleLine(message: string): string {
  return message.replace(/^[ \t>*_]*PR title:.*(\r?\n)?/im, "").trim();
}

/** The one system log line recording the injection. */
export function preferenceInjectionLogLine(sel: PreferenceSelection, budget: number): string {
  return `User preferences: injected ${sel.ids.length} preference(s), ~${sel.tokens}/${budget} tokens [${sel.ids.join(", ")}]`;
}

// ---------------------------------------------------------------------------
// Edit detection (PR title/body the user changed after the agent wrote it)
// ---------------------------------------------------------------------------

/** What the worker recorded when it opened a PR, to notice later edits by the user. */
export interface PrSnapshot {
  title: string;
  /** Hash of the body we created. */
  bodyHash: string;
  /** Set once an edit was learned from, so it's only learned once. */
  learned?: boolean;
}

export function parsePrSnapshot(raw: string | null | undefined): PrSnapshot | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw);
    return v && typeof v.title === "string" && typeof v.bodyHash === "string" ? v : null;
  } catch {
    return null;
  }
}

/** A tiny non-cryptographic hash (FNV-1a), enough to notice that a body changed. */
export function bodyHash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16);
}

/** The edit signal (if any) from the PR's current title/body vs what the agent wrote. */
export function detectPrEdit(snapshot: PrSnapshot | null, current: { title?: string | null; body?: string | null }, originalBody?: string | null): PreferenceSignal | null {
  if (!snapshot || snapshot.learned) return null;
  const title = current.title?.trim();
  if (title && title !== snapshot.title.trim()) return { kind: "output_edit", what: "pr_title", before: snapshot.title, after: title };
  const body = current.body ?? null;
  if (body !== null && bodyHash(body.replace(/\r\n/g, "\n").trim()) !== snapshot.bodyHash) {
    return { kind: "output_edit", what: "pr_body", before: originalBody ?? "(the agent's generated description)", after: body };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Measurement
// ---------------------------------------------------------------------------

export interface TaskPreferenceFields {
  preferenceTokens?: number | null;
  preferenceIds?: string | null;
  preferenceExtractionInputTokens?: number | null;
  preferenceExtractionOutputTokens?: number | null;
  preferenceExtractionCost?: number | null;
}

/** A task's preference overhead: injected tokens (latest run) and extraction cost. Null when untouched. */
export function taskPreferenceStats(t: TaskPreferenceFields) {
  const hasExtraction = t.preferenceExtractionInputTokens != null || t.preferenceExtractionOutputTokens != null;
  if (t.preferenceTokens == null && !hasExtraction) return null;
  return {
    injectedTokens: t.preferenceTokens ?? 0,
    injectedPreferenceIds: parseIdList(t.preferenceIds),
    extraction: hasExtraction
      ? {
          inputTokens: t.preferenceExtractionInputTokens ?? 0,
          outputTokens: t.preferenceExtractionOutputTokens ?? 0,
          estimatedCostUsd: t.preferenceExtractionCost != null ? Math.round(t.preferenceExtractionCost * 10000) / 10000 : null,
        }
      : null,
  };
}

/** Sums preference overhead over many tasks (get_task_stats). */
export function sumPreferenceStats(tasks: TaskPreferenceFields[]) {
  let injectedTokens = 0, tasksWithPreferences = 0, extractions = 0, input = 0, output = 0, cost = 0;
  for (const t of tasks) {
    if ((t.preferenceTokens ?? 0) > 0) { injectedTokens += t.preferenceTokens!; tasksWithPreferences++; }
    if (t.preferenceExtractionInputTokens != null || t.preferenceExtractionOutputTokens != null) {
      extractions++;
      input += t.preferenceExtractionInputTokens ?? 0;
      output += t.preferenceExtractionOutputTokens ?? 0;
      cost += t.preferenceExtractionCost ?? 0;
    }
  }
  return {
    injectedTokens,
    tasksWithPreferences,
    avgInjectedTokens: tasksWithPreferences ? Math.round(injectedTokens / tasksWithPreferences) : 0,
    extraction: { tasks: extractions, inputTokens: input, outputTokens: output, estimatedCostUsd: Math.round(cost * 10000) / 10000 },
  };
}
