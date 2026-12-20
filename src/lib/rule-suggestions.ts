/**
 * Rule suggestions — pure rules (no I/O; DB side in rule-suggestions-store.ts, the model call in
 * rule-suggestions-runtime.ts).
 *
 * Every request-changes comment is split into items, and each item gets a cheap keyword
 * signature (stemmed content words, no model call). An item joins the most similar existing
 * group (keyword Dice against the group's core keywords) or starts a new one. Groups are global,
 * so the same feedback on different repos lands in one group. When a group's feedback comes from
 * `threshold` distinct tasks (default 3), it becomes a suggestion: only then does one fast-model
 * call draft the rule text, from at most a few clipped comments.
 */
import { isTaskSpecific, keywords, lessonSimilarity } from "./repo-memory";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const DEFAULT_SUGGESTION_THRESHOLD = 3;
export const MIN_SUGGESTION_THRESHOLD = 2;
export const MAX_SUGGESTION_THRESHOLD = 20;
export const SUGGESTION_THRESHOLD_SETTING_KEY = "rule_suggestion_threshold";
/** On unless the value is "false". */
export const SUGGESTIONS_ENABLED_SETTING_KEY = "rule_suggestions_enabled";

/** Items kept per comment, and each item's stored length. */
export const MAX_ITEMS_PER_COMMENT = 5;
export const MAX_SIGNAL_CHARS = 300;
/** An item needs this many keywords to be worth grouping. */
export const MIN_ITEM_KEYWORDS = 2;
/** Keyword Dice against a group's core keywords needed to join it, plus a minimum overlap. */
export const GROUP_SIMILARITY = 0.5;
export const MIN_SHARED_KEYWORDS = 2;
/** Keywords kept in a group's signature (highest counts win). */
export const MAX_GROUP_KEYWORDS = 40;
/** Groups considered for a new item: recently active ones only, capped. */
export const GROUP_LOOKBACK_DAYS = 180;
export const MAX_CANDIDATE_GROUPS = 300;

/** The drafted rule: one short imperative sentence. */
export const MAX_RULE_CHARS = 200;
export const MAX_TITLE_CHARS = 60;
/** Draft input: at most this many comments, each clipped. */
export const DRAFT_MAX_COMMENTS = 5;
export const DRAFT_COMMENT_CHARS = 240;
export const DRAFT_MAX_OUTPUT_TOKENS = 200;

/** Default context is sent with every task on the repo: warn once it passes this. */
export const CONTEXT_WARN_CHARS = 2000;
export const DEFAULT_SNOOZE_DAYS = 7;
export const MAX_SNOOZE_DAYS = 90;

/** Heading the accepted rules go under in a skill's content. */
export const SKILL_RULES_HEADING = "## Rules from reviews";

export const SUGGESTION_STATUSES = ["collecting", "pending", "accepted", "dismissed"] as const;
export type SuggestionStatus = (typeof SUGGESTION_STATUSES)[number];
/** What the API lists: `snoozed` is a pending suggestion whose snooze hasn't run out. */
export const SUGGESTION_VIEWS = ["pending", "snoozed", "accepted", "dismissed", "collecting", "all"] as const;
export type SuggestionView = (typeof SUGGESTION_VIEWS)[number];

export const SUGGESTION_DESTINATIONS = ["repo_context", "skill", "preference"] as const;
export type SuggestionDestination = (typeof SUGGESTION_DESTINATIONS)[number];

export function isSuggestionDestination(v: unknown): v is SuggestionDestination {
  return typeof v === "string" && (SUGGESTION_DESTINATIONS as readonly string[]).includes(v);
}

// ---------------------------------------------------------------------------
// Signatures
// ---------------------------------------------------------------------------

/** Review chatter that says nothing about the topic. */
const FEEDBACK_STOPWORDS = new Set([
  "please", "again", "still", "remove", "fix", "fixed", "change", "changes", "update", "need", "needs", "want",
  "like", "can", "could", "would", "just", "sure", "thing", "stuff", "forgot", "forget", "keep", "put", "get",
  "got", "one", "ones", "here", "there", "what", "which", "who", "how", "why", "were", "was", "has", "have",
  "had", "been", "will", "these", "those", "them", "they", "their", "but", "too", "very", "more", "less",
  "some", "other", "same", "thank", "thanks", "looks", "look", "good", "great", "nice", "okay", "yes",
  "now", "next", "time", "times", "everything", "anything", "something", "nothing", "agent", "task",
  // contraction stems ("don't" tokenises as "don" + "t")
  "don", "doesn", "didn", "isn", "aren", "wasn", "won", "shouldn", "couldn", "wouldn", "can't", "cant",
]);

/** Light suffix stemming so "linter"/"lint" and "pushing"/"push" share a keyword. */
function stem(w: string): string {
  if (w.length > 5) {
    for (const suf of ["ing", "ed", "er", "es"]) {
      if (w.endsWith(suf) && w.length - suf.length >= 3) return w.slice(0, -suf.length);
    }
  }
  return w;
}

/** The item's keyword signature: content words, stemmed, sorted, without ids and numbers. */
export function feedbackKeywords(text: string): string[] {
  const out = new Set<string>();
  for (const w of keywords(text)) {
    if (FEEDBACK_STOPWORDS.has(w)) continue;
    if (/^\d+$/.test(w) || w.length > 30 || /^[0-9a-f]{8,}$/.test(w)) continue;
    const s = stem(w);
    if (!FEEDBACK_STOPWORDS.has(s)) out.add(s);
  }
  return [...out].sort();
}

function clipText(s: string, max: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

/**
 * Splits a comment into items (lines / bullets, then sentences), each with enough keywords,
 * de-duplicated and capped. A comment about three things gives three items, so one topic
 * can repeat across reviews even when the rest of each comment differs.
 */
export function splitFeedbackItems(text: string | null | undefined): { text: string; keywords: string[] }[] {
  if (!text) return [];
  const pieces: string[] = [];
  let inFence = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) { inFence = !inFence; continue; }
    if (inFence) continue;
    const l = line.replace(/^\s*([-*•>]|\d+[.)])\s+/, "").trim();
    if (!l || /^#{1,6}\s/.test(l)) continue;
    for (const s of l.split(/(?<=[.!?;])\s+(?=[A-Z"'`(])/)) if (s.trim()) pieces.push(s.trim());
  }
  const out: { text: string; keywords: string[] }[] = [];
  const seen = new Set<string>();
  for (const p of pieces) {
    const kw = feedbackKeywords(p);
    if (kw.length < MIN_ITEM_KEYWORDS) continue;
    const sig = kw.join(" ");
    if (seen.has(sig)) continue;
    seen.add(sig);
    out.push({ text: clipText(p, MAX_SIGNAL_CHARS), keywords: kw });
    if (out.length >= MAX_ITEMS_PER_COMMENT) break;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Grouping
// ---------------------------------------------------------------------------

export type KeywordCounts = Record<string, number>;

export interface GroupSignature {
  id: string;
  keywordCounts: KeywordCounts;
  signalCount: number;
}

export function parseKeywordCounts(raw: string | null | undefined): KeywordCounts {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw);
    if (!v || typeof v !== "object" || Array.isArray(v)) return {};
    const out: KeywordCounts = {};
    for (const [k, n] of Object.entries(v)) if (typeof n === "number" && n > 0) out[k] = n;
    return out;
  } catch {
    return {};
  }
}

export function parseStringList(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** The group's core: keywords in at least half of its items (every keyword for a single item). */
export function coreKeywords(g: Pick<GroupSignature, "keywordCounts" | "signalCount">): Set<string> {
  const min = Math.max(1, Math.ceil(g.signalCount / 2));
  return new Set(Object.entries(g.keywordCounts).filter(([, n]) => n >= min).map(([k]) => k));
}

/** Dice similarity between an item's keywords and a group's core, with the shared count. */
export function groupSimilarity(item: string[], g: Pick<GroupSignature, "keywordCounts" | "signalCount">): { score: number; shared: number } {
  const core = coreKeywords(g);
  if (item.length === 0 || core.size === 0) return { score: 0, shared: 0 };
  let shared = 0;
  for (const w of item) if (core.has(w)) shared++;
  return { score: (2 * shared) / (item.length + core.size), shared };
}

/** The most similar group the item may join, or null to start a new one. */
export function pickGroup(item: string[], groups: GroupSignature[], exclude: ReadonlySet<string> = new Set()): string | null {
  let best: { id: string; score: number } | null = null;
  for (const g of groups) {
    if (exclude.has(g.id)) continue;
    const { score, shared } = groupSimilarity(item, g);
    if (score < GROUP_SIMILARITY || shared < MIN_SHARED_KEYWORDS) continue;
    if (!best || score > best.score) best = { id: g.id, score };
  }
  return best?.id ?? null;
}

/** Adds an item's keywords to a group's counts, keeping the {@link MAX_GROUP_KEYWORDS} most common. */
export function addKeywordCounts(counts: KeywordCounts, item: string[]): KeywordCounts {
  const next: KeywordCounts = { ...counts };
  for (const w of item) next[w] = (next[w] ?? 0) + 1;
  const entries = Object.entries(next);
  if (entries.length <= MAX_GROUP_KEYWORDS) return next;
  entries.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return Object.fromEntries(entries.slice(0, MAX_GROUP_KEYWORDS));
}

// ---------------------------------------------------------------------------
// Threshold
// ---------------------------------------------------------------------------

export function parseThreshold(raw: string | null | undefined): number {
  const n = raw == null ? NaN : Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_SUGGESTION_THRESHOLD;
  return Math.min(MAX_SUGGESTION_THRESHOLD, Math.max(MIN_SUGGESTION_THRESHOLD, Math.round(n)));
}

/** A dismissed group comes back only once it has grown a lot: double, and at least 3 more tasks. */
export function resurfaceAt(dismissedAtCount: number): number {
  return Math.max(dismissedAtCount * 2, dismissedAtCount + 3);
}

export interface ThresholdInput {
  status: string;
  taskCount: number;
  dismissedAtCount: number | null;
}

/**
 * Whether the group should be drafted into a suggestion now — the only moment a model runs.
 * A collecting group reaching `threshold` distinct tasks; a dismissed one that grew past
 * {@link resurfaceAt}. Pending and accepted groups never re-draft.
 */
export function shouldDraft(g: ThresholdInput, threshold: number): boolean {
  if (g.status === "collecting") return g.taskCount >= threshold;
  if (g.status === "dismissed") return g.taskCount >= resurfaceAt(g.dismissedAtCount ?? g.taskCount);
  return false;
}

/** The listed state: a pending suggestion snoozed into the future shows as `snoozed`. */
export function suggestionView(s: { status: string; snoozedUntil: Date | null }, now: Date): Exclude<SuggestionView, "all"> {
  if (s.status === "pending" && s.snoozedUntil && s.snoozedUntil.getTime() > now.getTime()) return "snoozed";
  return (SUGGESTION_STATUSES as readonly string[]).includes(s.status) ? (s.status as SuggestionStatus) : "collecting";
}

export function parseSnoozeDays(raw: unknown): number {
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
  if (!Number.isFinite(n)) return DEFAULT_SNOOZE_DAYS;
  return Math.min(MAX_SNOOZE_DAYS, Math.max(1, Math.round(n)));
}

// ---------------------------------------------------------------------------
// Drafting
// ---------------------------------------------------------------------------

export const DRAFT_SYSTEM_PROMPT = `A reviewer keeps giving AI coding agents the same feedback. Turn it into ONE permanent rule the agents will follow on every future task.
Reply with JSON only: {"rule": "...", "title": "...", "howto": false}
- rule: one short imperative sentence (max 160 characters), general — no task ids, URLs, issue numbers or "this PR".
- title: a 2-5 word name for the rule.
- howto: true only if it is a reusable multi-step procedure rather than a single constraint.`;

/** The draft call's user message: the grouped comments, de-duplicated and clipped. */
export function buildDraftInput(comments: string[]): string {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const c of comments) {
    const t = clipText(c, DRAFT_COMMENT_CHARS);
    const k = t.toLowerCase();
    if (!t || seen.has(k)) continue;
    seen.add(k);
    lines.push(`- ${t}`);
    if (lines.length >= DRAFT_MAX_COMMENTS) break;
  }
  return `Repeated review feedback:\n${lines.join("\n")}`;
}

/** One line, imperative-ish (no "please"/"you should"), capitalised, ending in a full stop, capped. */
export function normalizeRuleText(raw: unknown): string {
  if (typeof raw !== "string") return "";
  let s = raw.replace(/\s+/g, " ").trim();
  s = s.replace(/^([-*•]|\d+[.)])\s+/, "").replace(/^["'`]+|["'`]+$/g, "").trim();
  s = s.replace(/^(please|pls|you (should|must|need to|have to|forgot to)|(don'?t|do not) forget to|make sure (that )?(you )?|(always )?remember to)\s+/i, "").trim();
  s = s.replace(/^please\s+/i, "").trim();
  if (!s) return "";
  s = s[0].toUpperCase() + s.slice(1);
  if (s.length > MAX_RULE_CHARS) {
    const cut = s.slice(0, MAX_RULE_CHARS - 1);
    const space = cut.lastIndexOf(" ");
    s = `${(space > MAX_RULE_CHARS * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.-]+$/, "")}…`;
  } else if (!/[.!?…]$/.test(s)) {
    s = `${s}.`;
  }
  return s;
}

export function normalizeTitle(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const t = raw.replace(/\s+/g, " ").replace(/^["'`]+|["'`.]+$/g, "").trim();
  return t.length > MAX_TITLE_CHARS ? t.slice(0, MAX_TITLE_CHARS).trimEnd() : t;
}

export interface DraftedRule {
  rule: string;
  title: string;
  howto: boolean;
}

/** Parses the model's JSON reply (tolerating fences / prose around it). Null when unusable. */
export function parseDraftReply(raw: string): DraftedRule | null {
  const m = raw.match(/\{[\s\S]*\}/);
  if (!m) return null;
  let v: unknown;
  try { v = JSON.parse(m[0]); } catch { return null; }
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const rule = normalizeRuleText(o.rule);
  if (!rule || isTaskSpecific(rule)) return null;
  return { rule, title: normalizeTitle(o.title) || titleFromKeywords(feedbackKeywords(rule)), howto: o.howto === true };
}

function titleFromKeywords(kw: string[]): string {
  const t = kw.slice(0, 3).join(" ");
  return t ? t[0].toUpperCase() + t.slice(1) : "Review rule";
}

/**
 * No model (none usable, or its reply was unusable): the most representative comment — the one
 * most similar to the others, shortest on a tie — becomes the rule as written.
 */
export function fallbackDraft(comments: string[]): DraftedRule {
  const usable = comments.map((c) => clipText(c, MAX_RULE_CHARS)).filter((c) => c && !isTaskSpecific(c));
  const pool = usable.length ? usable : comments.map((c) => clipText(c, MAX_RULE_CHARS));
  let best = pool[0] ?? "";
  let bestScore = -1;
  for (const c of pool) {
    const score = pool.reduce((sum, o) => (o === c ? sum : sum + lessonSimilarity(c, o)), 0);
    if (score > bestScore || (score === bestScore && c.length < best.length)) { best = c; bestScore = score; }
  }
  return { rule: normalizeRuleText(best), title: titleFromKeywords(feedbackKeywords(best)), howto: false };
}

// ---------------------------------------------------------------------------
// Destination
// ---------------------------------------------------------------------------

export interface DestinationInput {
  /** Each member item's repo keys. */
  memberRepoKeys: string[][];
  /** Share of member items that are about output style (commit/PR/summary/tone), 0..1. */
  styleShare: number;
  howto: boolean;
  /** normalizeScope() key → saved repo URL. */
  savedRepos: ReadonlyMap<string, string>;
  /** Skills in the library (git ones are read-only, so never appended to). */
  skills: { name: string; description: string; source: string }[];
  /** The group's core keywords, matched against skills. */
  core: string[];
  title: string;
  /** Whether user preferences are available (switched on). */
  preferencesEnabled: boolean;
}

export interface Destination {
  destination: SuggestionDestination;
  repoUrl: string | null;
  skillName: string | null;
  /** Why this destination — shown next to the suggestion. */
  reason: string;
}

/** A manual skill whose name + description shares enough keywords with the group. */
export function matchingSkill(core: string[], skills: DestinationInput["skills"]): string | null {
  let best: { name: string; score: number } | null = null;
  for (const s of skills) {
    if (s.source === "git") continue;
    const kw = new Set(feedbackKeywords(`${s.name.replace(/[-_]/g, " ")} ${s.description}`));
    if (kw.size === 0 || core.length === 0) continue;
    let shared = 0;
    for (const w of core) if (kw.has(w)) shared++;
    const score = (2 * shared) / (kw.size + core.length);
    if (shared >= MIN_SHARED_KEYWORDS && score >= 0.3 && (!best || score > best.score)) best = { name: s.name, score };
  }
  return best?.name ?? null;
}

/** A skill name from the drafted title, unique against the library. */
export function newSkillName(title: string, taken: ReadonlySet<string>): string {
  const base = (title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50) || "review-rule").replace(/-+$/, "");
  let name = base;
  for (let i = 2; taken.has(name); i++) name = `${base}-${i}`;
  return name;
}

/**
 * Where an accepted rule should go:
 * - output style (most items about commit/PR/summary/tone) → the user's preferences;
 * - every item from one saved repo, and not a how-to → that repo's default context;
 * - otherwise (spans repos, no saved repo, or a reusable how-to) → a skill: an existing manual
 *   skill on the same topic gets the rule appended, else a new one.
 */
export function recommendDestination(i: DestinationInput): Destination {
  if (i.preferencesEnabled && i.styleShare >= 0.5) {
    return { destination: "preference", repoUrl: null, skillName: null, reason: "It is about how outputs are written (style), so it belongs in your preferences." };
  }
  const sets = i.memberRepoKeys.map((k) => new Set(k));
  const common = sets.length ? [...sets[0]].filter((k) => sets.every((s) => s.has(k))) : [];
  const distinct = new Set(i.memberRepoKeys.flat());
  const savedCommon = common.find((k) => i.savedRepos.has(k));
  if (!i.howto && distinct.size === common.length && savedCommon) {
    return { destination: "repo_context", repoUrl: i.savedRepos.get(savedCommon)!, skillName: null, reason: "All of this feedback was on one repository, so it goes in that repo's default context." };
  }
  const existing = matchingSkill(i.core, i.skills);
  const why = i.howto
    ? "It is a reusable how-to"
    : distinct.size > 1
      ? `It came up on ${distinct.size} repositories`
      : distinct.size === 0 ? "It came up on tasks without a repository" : "Its repository isn't saved, so it has no default context";
  if (existing) return { destination: "skill", repoUrl: null, skillName: existing, reason: `${why}; added to the existing "${existing}" skill.` };
  return { destination: "skill", repoUrl: null, skillName: newSkillName(i.title, new Set(i.skills.map((s) => s.name))), reason: `${why}, so it becomes a skill.` };
}

// ---------------------------------------------------------------------------
// Applying
// ---------------------------------------------------------------------------

function bare(line: string): string {
  return line.replace(/^\s*([-*•]|\d+[.)])\s+/, "").trim();
}

function sameRule(a: string, b: string): boolean {
  const n = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  return n(a) === n(b);
}

export interface MergeResult {
  text: string;
  /** "added" (new line), "replaced" (a near-duplicate line was reworded), "unchanged" (already there). */
  outcome: "added" | "replaced" | "unchanged";
  replaced: string | null;
}

/**
 * Merges a rule into free text (a repo's default context or a skill's content) without
 * duplicating it: an identical line → unchanged; a near-duplicate (keyword Jaccard ≥ 0.6) is
 * reworded in place; otherwise the rule is appended as a bullet — under `heading` when given
 * (created at the end if missing), else at the end of the text.
 */
export function mergeRuleIntoText(existing: string | null | undefined, rule: string, heading?: string): MergeResult {
  const text = (existing ?? "").replace(/\s+$/, "");
  const lines = text ? text.split("\n") : [];
  for (let i = 0; i < lines.length; i++) {
    const b = bare(lines[i]);
    if (!b || /^#{1,6}\s/.test(b)) continue;
    if (sameRule(b, rule)) return { text: existing ?? "", outcome: "unchanged", replaced: null };
  }
  for (let i = 0; i < lines.length; i++) {
    const b = bare(lines[i]);
    if (!b || /^#{1,6}\s/.test(b)) continue;
    if (lessonSimilarity(b, rule) >= 0.6) {
      const prefix = lines[i].match(/^\s*([-*•]|\d+[.)])\s+/)?.[0] ?? "";
      const next = [...lines];
      next[i] = `${prefix}${rule}`;
      return { text: next.join("\n"), outcome: "replaced", replaced: b };
    }
  }
  const bullet = `- ${rule}`;
  if (heading) {
    const h = lines.findIndex((l) => l.trim() === heading);
    if (h >= 0) {
      let end = h + 1;
      while (end < lines.length && !/^#{1,6}\s/.test(lines[end].trim())) end++;
      while (end > h + 1 && !lines[end - 1].trim()) end--;
      const next = [...lines.slice(0, end), bullet, ...lines.slice(end)];
      return { text: next.join("\n"), outcome: "added", replaced: null };
    }
    return { text: text ? `${text}\n\n${heading}\n\n${bullet}` : `${heading}\n\n${bullet}`, outcome: "added", replaced: null };
  }
  if (!text) return { text: bullet, outcome: "added", replaced: null };
  const lastIsBullet = /^\s*([-*•]|\d+[.)])\s+/.test(lines[lines.length - 1]);
  return { text: `${text}${lastIsBullet ? "\n" : "\n\n"}${bullet}`, outcome: "added", replaced: null };
}

/** A warning once the default context (sent with every task on the repo) passes the size threshold. */
export function contextSizeWarning(text: string | null | undefined): string | null {
  const n = (text ?? "").length;
  if (n <= CONTEXT_WARN_CHARS) return null;
  return `The repo's default context is now ${n} characters (~${Math.ceil(n / 4)} tokens) and is sent with every task on the repo; consider trimming it (over ${CONTEXT_WARN_CHARS}).`;
}

/** A new skill's content for an accepted rule. */
export function newSkillContent(title: string, rule: string): string {
  return `# ${title || "Review rule"}\n\n${SKILL_RULES_HEADING}\n\n- ${rule}\n`;
}
