// Voice — the built-in writing-style skill, pure half (no I/O, unit-tested in
// __tests__/voice.test.ts). The DB half is voice-store.ts, the model calls voice-runtime.ts.
//
// The Voice skill is one row in the Skills Library (`Skill.builtIn = "voice"`): a short page
// describing how the user writes. Unlike ordinary skills it isn't staged for every task — it is
// pasted into the prompt of tasks that produce external communication (emails, blog posts,
// support replies, social captions), decided per task by voiceDecision():
//
//   - label `external-comms` → included (the worker adds the label when it detects such a task,
//     so the choice is visible on the task and can be undone);
//   - label `no-voice`       → never included (manual opt-out wins);
//   - otherwise              → detectExternalComms() on the title/description, unless automatic
//                              inclusion is switched off on the Voice page.
//
// It is built by an onboarding flow (VOICE_QUESTIONS + 3–5 writing samples → a drafted skill)
// and learns from edits: a before/after pair (or request-changes feedback on such a task)
// becomes ONE proposed rule that waits in the Inbox (kind `voice_rule`) and is merged under
// LEARNED_HEADING when approved. Every change is a new SkillVersion, so it can be rolled back.
// It is kept short (VOICE_SOFT_LIMIT_CHARS ≈ one page) because it rides along on many tasks.

export const VOICE_SKILL_KEY = "voice";
export const VOICE_SKILL_NAME = "voice";
export const VOICE_SKILL_DESCRIPTION =
  "The user's writing voice: tone, formality, structure, sign-offs and phrases to use or avoid. Built in; " +
  "included automatically in tasks that write external communication (emails, blog posts, support replies, social captions).";

/** Label that opts a task in (added automatically when one is detected). */
export const EXTERNAL_COMMS_LABEL = "external-comms";
/** Label that opts a task out, whatever it looks like. */
export const NO_VOICE_LABEL = "no-voice";

/** Setting row: "false" turns automatic detection off (the labels still work). */
export const VOICE_AUTO_INCLUDE_SETTING_KEY = "voice_auto_include";
/** Setting row: the last onboarding answers and samples (JSON), so the flow can be re-run. */
export const VOICE_ONBOARDING_SETTING_KEY = "voice_onboarding";

/** About one page of text. Past this the page warns; nothing is refused. */
export const VOICE_SOFT_LIMIT_CHARS = 3000;
export const LEARNED_HEADING = "## Learned from edits";

export const MIN_SAMPLES = 3;
export const MAX_SAMPLES = 5;
export const MAX_SAMPLE_CHARS = 6000;
export const MAX_ANSWER_CHARS = 1000;
export const MAX_EDIT_CHARS = 20_000;
export const MAX_RULE_CHARS = 240;

export const VERSION_SOURCES = ["onboarding", "edit", "learned", "rollback", "agent"] as const;
export type VoiceVersionSource = (typeof VERSION_SOURCES)[number];

export type Result<T> = { ok: true; value: T } | { ok: false; error: string };

// ---------------------------------------------------------------------------------------
// Size
// ---------------------------------------------------------------------------------------

export interface VoiceSize {
  chars: number;
  words: number;
  /** Rough token estimate (chars / 4). */
  tokens: number;
  limit: number;
  over: boolean;
  /** 0–100+, for a meter. */
  percent: number;
  warning: string | null;
}

export function voiceSize(content: string): VoiceSize {
  const text = content ?? "";
  const chars = text.length;
  const words = text.trim() ? text.trim().split(/\s+/).length : 0;
  const over = chars > VOICE_SOFT_LIMIT_CHARS;
  return {
    chars,
    words,
    tokens: Math.ceil(chars / 4),
    limit: VOICE_SOFT_LIMIT_CHARS,
    over,
    percent: Math.round((chars / VOICE_SOFT_LIMIT_CHARS) * 100),
    warning: over
      ? `The Voice skill is ${chars.toLocaleString("en-US")} characters — over the ~1 page limit (${VOICE_SOFT_LIMIT_CHARS.toLocaleString("en-US")}). ` +
        "It's added to every external-communication task, so merge overlapping rules and cut examples to keep it cheap."
      : null,
  };
}

// ---------------------------------------------------------------------------------------
// Which tasks get it
// ---------------------------------------------------------------------------------------

export function parseLabels(raw: string | string[] | null | undefined): string[] {
  if (Array.isArray(raw)) return raw.filter((l): l is string => typeof l === "string");
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((l): l is string => typeof l === "string") : [];
  } catch {
    return [];
  }
}

const hasLabel = (labels: string[], label: string) => labels.some((l) => l.trim().toLowerCase() === label);

// Nouns that only ever mean writing for other people.
const STRONG_COMMS = [
  "blog post", "blogpost", "newsletter", "press release", "cold email", "outreach email", "follow-up email",
  "support reply", "support replies", "support response", "customer reply", "customer replies", "customer email",
  "social post", "social media post", "linkedin post", "instagram caption", "tiktok caption", "caption", "captions",
  "tweet", "tweets", "twitter thread", "x thread", "cover letter", "announcement post", "email campaign", "email reply",
];
// Nouns that are comms only when something is being written.
const WEAK_COMMS = [
  "email", "emails", "e-mail", "reply", "replies", "response", "message", "messages", "post", "posts", "article",
  "announcement", "letter", "comment", "comments", "dm", "review response", "update for customers", "linkedin", "instagram",
];
const WRITING_VERBS = ["write", "draft", "compose", "reply", "respond", "answer", "post", "rewrite", "send", "prepare", "pen"];

function wordRegex(words: string[]): RegExp {
  const alts = words
    .slice()
    .sort((a, b) => b.length - a.length)
    .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/ /g, "\\s+"));
  return new RegExp(`\\b(${alts.join("|")})\\b`, "i");
}
const STRONG_RE = wordRegex(STRONG_COMMS);
const WEAK_RE = wordRegex(WEAK_COMMS);
const VERB_RE = new RegExp(`\\b(${WRITING_VERBS.join("|")})(s|es|ed|ing)?\\b`, "i");

/**
 * Whether a task looks like it writes external communication. A strong noun ("blog post",
 * "newsletter", "caption") is enough; a weak one ("email", "reply") needs a writing verb too.
 * Coding tasks only count when the title says so, so "fix the email validation" stays out.
 */
export function detectExternalComms(t: { title?: string | null; description?: string | null; workload?: string | null }): string | null {
  const title = t.title ?? "";
  const text = t.workload === "coding" ? title : `${title}\n${(t.description ?? "").slice(0, 4000)}`;
  const strong = text.match(STRONG_RE);
  if (strong) return strong[0].toLowerCase().replace(/\s+/g, " ");
  const weak = text.match(WEAK_RE);
  if (weak && VERB_RE.test(text)) return weak[0].toLowerCase();
  return null;
}

export type VoiceReason = "label" | "opted_out" | "detected" | "auto_off" | "not_comms" | "empty";

export interface VoiceDecision {
  include: boolean;
  reason: VoiceReason;
  /** What detection matched ("blog post"). */
  matched: string | null;
  /** The worker should add EXTERNAL_COMMS_LABEL to the task (detected, not labelled yet). */
  addLabel: boolean;
}

export function voiceDecision(t: {
  labels: string | string[] | null | undefined;
  title?: string | null;
  description?: string | null;
  workload?: string | null;
  autoInclude: boolean;
  voiceContent: string;
}): VoiceDecision {
  const labels = parseLabels(t.labels);
  const no = (reason: VoiceReason, matched: string | null = null): VoiceDecision => ({ include: false, reason, matched, addLabel: false });
  if (hasLabel(labels, NO_VOICE_LABEL)) return no("opted_out");
  const labelled = hasLabel(labels, EXTERNAL_COMMS_LABEL);
  const matched = labelled ? null : detectExternalComms(t);
  if (!labelled && !matched) return no("not_comms");
  if (!labelled && !t.autoInclude) return no("auto_off", matched);
  if (!t.voiceContent.trim()) return { include: false, reason: "empty", matched, addLabel: !labelled };
  return { include: true, reason: labelled ? "label" : "detected", matched, addLabel: !labelled };
}

/** Whether a task's labels opt it into the Voice skill (the task page's panel, learning from its feedback). */
export function taskUsesVoice(labels: string | string[] | null | undefined): boolean {
  const l = parseLabels(labels).map((x) => x.trim().toLowerCase());
  return l.includes(EXTERNAL_COMMS_LABEL) && !l.includes(NO_VOICE_LABEL);
}

export function describeVoiceDecision(d: VoiceDecision): string {
  switch (d.reason) {
    case "label": return `Voice: included (task labelled "${EXTERNAL_COMMS_LABEL}").`;
    case "detected": return `Voice: included — looks like external communication ("${d.matched}"); labelled "${EXTERNAL_COMMS_LABEL}". Add the "${NO_VOICE_LABEL}" label to opt out.`;
    case "opted_out": return `Voice: not included (task labelled "${NO_VOICE_LABEL}").`;
    case "auto_off": return `Voice: not included — looks like external communication ("${d.matched}") but automatic inclusion is off. Label the task "${EXTERNAL_COMMS_LABEL}" to include it.`;
    case "empty": return `Voice: this task writes external communication but the Voice skill is empty — set it up on Skills → Voice.`;
    default: return "";
  }
}

/** The prompt section for an included task. The skill is short, so it's pasted in whole. */
export function buildVoicePromptSection(content: string): string {
  return [
    "## Writing voice",
    "This task writes external communication, so any text meant for other people (emails, posts, replies, captions, " +
      "announcements) must be written in the user's own voice, following the guide below. It doesn't apply to code, " +
      "commit messages, PR descriptions or your notes to the user. Where the task's own instructions conflict with it, the task wins.",
    "",
    content.trim(),
  ].join("\n");
}

// ---------------------------------------------------------------------------------------
// Onboarding
// ---------------------------------------------------------------------------------------

export interface VoiceQuestion {
  id: string;
  question: string;
  hint: string;
}

export const VOICE_QUESTIONS: VoiceQuestion[] = [
  { id: "audience", question: "Who do you usually write to?", hint: "Customers, investors, your team, a developer audience, friends of the brand…" },
  { id: "tone", question: "How would you describe your tone in three words?", hint: "e.g. warm, direct, a bit dry" },
  { id: "formality", question: "How formal are you?", hint: "Casual and first-name, friendly-professional, or formal. Contractions? Slang?" },
  { id: "length", question: "How long are your messages and sentences?", hint: "Short and punchy, or thorough? One idea per paragraph?" },
  { id: "openers", question: "How do you open a message?", hint: "\"Hi Sam,\", straight into the point, a one-line summary first…" },
  { id: "signoff", question: "How do you sign off?", hint: "e.g. \"Cheers, Joe\", \"Thanks,\", no sign-off on social" },
  { id: "use", question: "Words or phrases you like to use?", hint: "Pet phrases, product names spelled a certain way, British/American spelling" },
  { id: "avoid", question: "Words or phrases you never want to see?", hint: "e.g. \"I hope this finds you well\", \"delve\", \"game-changer\", exclamation marks" },
  { id: "formatting", question: "Formatting habits?", hint: "Bullets or prose, emoji, bold, headings, hashtags on social" },
  { id: "other", question: "Anything else an assistant writing as you should know?", hint: "How you handle bad news, humour, apologies, calls to action…" },
];

export interface OnboardingInput {
  answers: Record<string, string>;
  samples: string[];
}

/** Validates onboarding answers + samples. Warnings are advice (e.g. fewer than 3 samples). */
export function parseOnboardingInput(body: unknown): Result<OnboardingInput & { warnings: string[] }> {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "Expected a JSON object with answers and samples." };
  const b = body as Record<string, unknown>;
  const answers: Record<string, string> = {};
  if (b.answers !== undefined && b.answers !== null) {
    if (typeof b.answers !== "object" || Array.isArray(b.answers)) return { ok: false, error: "answers must be an object of question id → answer." };
    const known = new Set(VOICE_QUESTIONS.map((q) => q.id));
    for (const [k, v] of Object.entries(b.answers as Record<string, unknown>)) {
      if (!known.has(k)) return { ok: false, error: `Unknown question id "${k}". Ids: ${[...known].join(", ")}.` };
      if (v === null || v === undefined) continue;
      if (typeof v !== "string") return { ok: false, error: `The answer to "${k}" must be a string.` };
      const s = v.trim();
      if (s.length > MAX_ANSWER_CHARS) return { ok: false, error: `The answer to "${k}" must be at most ${MAX_ANSWER_CHARS} characters.` };
      if (s) answers[k] = s;
    }
  }
  const samples: string[] = [];
  if (b.samples !== undefined && b.samples !== null) {
    if (!Array.isArray(b.samples)) return { ok: false, error: "samples must be an array of strings." };
    for (const v of b.samples) {
      if (typeof v !== "string") return { ok: false, error: "samples must be an array of strings." };
      const s = v.trim();
      if (!s) continue;
      if (s.length > MAX_SAMPLE_CHARS) return { ok: false, error: `Each sample must be at most ${MAX_SAMPLE_CHARS} characters — paste an excerpt.` };
      samples.push(s);
    }
  }
  if (samples.length > MAX_SAMPLES) return { ok: false, error: `At most ${MAX_SAMPLES} samples.` };
  if (Object.keys(answers).length === 0 && samples.length === 0) return { ok: false, error: "Answer at least one question or add a writing sample." };
  const warnings: string[] = [];
  if (samples.length < MIN_SAMPLES) warnings.push(`Only ${samples.length} writing sample${samples.length === 1 ? "" : "s"} — ${MIN_SAMPLES}–${MAX_SAMPLES} give a much better draft.`);
  const unanswered = VOICE_QUESTIONS.filter((q) => !answers[q.id]).length;
  if (unanswered > 3) warnings.push(`${unanswered} of ${VOICE_QUESTIONS.length} questions unanswered.`);
  return { ok: true, value: { answers, samples, warnings } };
}

export const DRAFT_SYSTEM_PROMPT = `You write a "voice guide": a short style skill that AI agents follow when they write emails, blog posts, support replies and social captions on the user's behalf.

From the user's answers and writing samples, write the guide in markdown:
- Start with one line summarising the voice.
- Then these sections, each a few terse bullets: "## Tone", "## Structure & length", "## Openers & sign-offs", "## Use", "## Avoid".
- Infer concrete, checkable rules from the samples (typical sentence length, contractions, spelling variant, punctuation, emoji, how they open and close). Prefer rules over adjectives.
- Quote at most two very short phrases from the samples as examples. Never copy whole samples.
- Keep it under 2,500 characters. No preamble, no closing remarks, no code fences — output only the guide.`;

export function buildDraftInput(input: OnboardingInput): string {
  const qa = VOICE_QUESTIONS.filter((q) => input.answers[q.id]).map((q) => `Q: ${q.question}\nA: ${input.answers[q.id]}`);
  const samples = input.samples.map((s, i) => `<sample ${i + 1}>\n${s.slice(0, MAX_SAMPLE_CHARS)}\n</sample ${i + 1}>`);
  return [
    qa.length ? `## Answers\n\n${qa.join("\n\n")}` : "## Answers\n\n(none)",
    samples.length ? `## Writing samples\n\n${samples.join("\n\n")}` : "## Writing samples\n\n(none)",
  ].join("\n\n");
}

/** Strips a code fence or a preamble line a model sometimes adds. */
export function normalizeDraft(raw: string): string {
  let s = (raw ?? "").trim();
  const fence = s.match(/^```(?:markdown|md)?\s*\n([\s\S]*?)\n```$/);
  if (fence) s = fence[1].trim();
  s = s.replace(/^(here(?:'s| is) (?:the|your) [^\n]*:\s*\n)/i, "");
  return s.trim();
}

function sentences(text: string): string[] {
  return text
    .replace(/\s+/g, " ")
    .split(/(?<=[.!?])\s+(?=[A-Z"'“‘(])/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function avgSentenceWords(text: string): number {
  const ss = sentences(text);
  if (!ss.length) return 0;
  return ss.reduce((n, s) => n + s.split(/\s+/).length, 0) / ss.length;
}

/** Simple facts about a set of samples (used by the no-model draft). */
export function sampleTraits(samples: string[]): string[] {
  const all = samples.join("\n\n");
  if (!all.trim()) return [];
  const traits: string[] = [];
  const avg = avgSentenceWords(all);
  if (avg > 0) traits.push(avg <= 14 ? `Short sentences (about ${Math.round(avg)} words).` : `Sentences average about ${Math.round(avg)} words.`);
  const words = all.split(/\s+/).length || 1;
  const contractions = (all.match(/\b\w+'(s|re|ve|ll|d|t|m)\b/gi) ?? []).length;
  if (contractions / words > 0.01) traits.push("Uses contractions (it's, we're, don't).");
  const bangs = (all.match(/!/g) ?? []).length;
  if (bangs === 0) traits.push("No exclamation marks.");
  if (/[\u{1F300}-\u{1FAFF}]/u.test(all)) traits.push("Uses the occasional emoji.");
  else traits.push("No emoji.");
  if (/\b(colour|organis|realis|favourite|centre)\w*/i.test(all)) traits.push("British spelling.");
  else if (/\b(color|organiz|realiz|favorite|center)\w*/i.test(all)) traits.push("American spelling.");
  return traits;
}

/** The guide without a model: the answers laid out in the same sections, plus sample traits. */
export function fallbackVoiceDraft(input: OnboardingInput): string {
  const a = input.answers;
  const bullet = (v: string | undefined) => (v ? v.split(/\n+|;\s*/).map((s) => s.trim()).filter(Boolean).map((s) => `- ${s}`) : []);
  const section = (heading: string, lines: string[]) => (lines.length ? [`## ${heading}`, ...lines, ""] : []);
  const traits = sampleTraits(input.samples);
  const summary = [a.tone && `Tone: ${a.tone}`, a.audience && `writing for ${a.audience}`].filter(Boolean).join(", ");
  return [
    summary ? `${summary}.` : "How I write.",
    "",
    ...section("Tone", [...bullet(a.tone), ...bullet(a.formality), ...bullet(a.other)]),
    ...section("Structure & length", [...bullet(a.length), ...bullet(a.formatting), ...traits.map((t) => `- ${t}`)]),
    ...section("Openers & sign-offs", [...bullet(a.openers), ...bullet(a.signoff)]),
    ...section("Use", bullet(a.use)),
    ...section("Avoid", bullet(a.avoid)),
  ]
    .join("\n")
    .trim();
}

// ---------------------------------------------------------------------------------------
// Learning from edits
// ---------------------------------------------------------------------------------------

export interface LearnInput {
  before: string | null;
  after: string | null;
  feedback: string | null;
}

export function parseLearnInput(body: unknown): Result<LearnInput & { taskId: string | null }> {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "Expected a JSON object." };
  const b = body as Record<string, unknown>;
  const str = (k: string): Result<string | null> => {
    const v = b[k];
    if (v === undefined || v === null) return { ok: true, value: null };
    if (typeof v !== "string") return { ok: false, error: `${k} must be a string.` };
    if (v.length > MAX_EDIT_CHARS) return { ok: false, error: `${k} must be at most ${MAX_EDIT_CHARS} characters.` };
    return { ok: true, value: v.trim() ? v : null };
  };
  const before = str("before"); if (!before.ok) return before;
  const after = str("after"); if (!after.ok) return after;
  const feedback = str("feedback"); if (!feedback.ok) return feedback;
  const taskId = str("taskId"); if (!taskId.ok) return taskId;
  const hasPair = before.value !== null && after.value !== null;
  if (!hasPair && !feedback.value) return { ok: false, error: "Pass before and after (the text as written and as you edited it), or feedback." };
  if (hasPair && before.value!.trim() === after.value!.trim() && !feedback.value) return { ok: false, error: "before and after are the same — nothing to learn." };
  return { ok: true, value: { before: before.value, after: after.value, feedback: feedback.value, taskId: taskId.value } };
}

export type DiffLine = { type: "same" | "add" | "del"; text: string };

/** Line diff (LCS). Big inputs fall back to "all removed, all added". */
export function lineDiff(before: string, after: string): DiffLine[] {
  const a = before.split("\n");
  const b = after.split("\n");
  if (a.length * b.length > 250_000) return [...a.map((text) => ({ type: "del" as const, text })), ...b.map((text) => ({ type: "add" as const, text }))];
  const dp: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { out.push({ type: "same", text: a[i] }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) out.push({ type: "del", text: a[i++] });
    else out.push({ type: "add", text: b[j++] });
  }
  while (i < a.length) out.push({ type: "del", text: a[i++] });
  while (j < b.length) out.push({ type: "add", text: b[j++] });
  return out;
}

/** "-"/"+" lines of a diff, unchanged lines dropped (for prompts and the Inbox). */
export function formatDiff(lines: DiffLine[], max = 60): string {
  const changed = lines.filter((l) => l.type !== "same");
  const shown = changed.slice(0, max).map((l) => `${l.type === "add" ? "+" : "-"} ${l.text}`);
  if (changed.length > max) shown.push(`… ${changed.length - max} more changed lines`);
  return shown.join("\n");
}

/** Sentence-level diff, which reads better for prose than lines (a paragraph is one line). */
export function sentenceDiff(before: string, after: string): DiffLine[] {
  return lineDiff(sentences(before).join("\n"), sentences(after).join("\n"));
}

export const LEARN_SYSTEM_PROMPT = `The user edited (or gave feedback on) text an AI agent wrote on their behalf — an email, post, reply or caption. Work out what the change says about how they want to sound, as ONE concise, reusable writing rule for their voice guide.

Rules:
- Only writing style counts: tone, length, structure, wording, openers, sign-offs, formatting. Ignore factual corrections and content specific to this one message.
- The rule must apply to future messages, be checkable, and be at most ~25 words. Combine at most two related points with a semicolon, e.g. "Shorter sentences; never open with \\"I hope this finds you well\\"".
- Don't repeat something the current guide already says.
- If the change teaches nothing reusable about style, answer with rule null.

Reply with JSON only: {"rule": string | null, "reason": "one short sentence on what in the edit shows this"}`;

export function buildLearnInput(input: LearnInput, currentGuide: string): string {
  const parts = [`## Current voice guide\n\n${currentGuide.trim() || "(empty)"}`];
  if (input.before !== null && input.after !== null) {
    parts.push(`## Changes (sentence diff, - written by the agent, + the user's version)\n\n${formatDiff(sentenceDiff(input.before, input.after), 80)}`);
    parts.push(`## Agent's version\n\n${input.before.slice(0, 6000)}`, `## User's version\n\n${input.after.slice(0, 6000)}`);
  } else if (input.before !== null) {
    parts.push(`## Agent's version\n\n${input.before.slice(0, 6000)}`);
  }
  if (input.feedback) parts.push(`## User's feedback\n\n${input.feedback.slice(0, 4000)}`);
  return parts.join("\n\n");
}

export function normalizeRule(raw: unknown): string {
  if (typeof raw !== "string") return "";
  let s = raw.replace(/\s+/g, " ").trim().replace(/^[-*•]\s*/, "");
  if (s.length > MAX_RULE_CHARS) s = `${s.slice(0, MAX_RULE_CHARS - 1).trimEnd()}…`;
  return s;
}

/** The model's reply → a rule, `null` rule (nothing to learn), or `undefined` (unparseable). */
export function parseLearnReply(raw: string): { rule: string | null; reason: string | null } | undefined {
  const m = (raw ?? "").match(/\{[\s\S]*\}/);
  if (!m) return undefined;
  try {
    const v = JSON.parse(m[0]) as { rule?: unknown; reason?: unknown };
    const rule = v.rule === null ? null : normalizeRule(v.rule);
    const reason = typeof v.reason === "string" && v.reason.trim() ? v.reason.trim().slice(0, 300) : null;
    return { rule: rule || null, reason };
  } catch {
    return undefined;
  }
}

const PLEASANTRY_RE = /^(i hope (this|you)|hope (this|you)|i trust|thank you for reaching out|thanks for reaching out|i wanted to reach out|just wanted to|i am writing to|i'm writing to|happy (monday|friday)|dear )/i;

function firstLine(text: string): string {
  return text.trim().split("\n").map((l) => l.trim()).filter(Boolean)[0] ?? "";
}
function lastLines(text: string, n: number): string {
  return text.trim().split("\n").map((l) => l.trim()).filter(Boolean).slice(-n).join(" ");
}

/**
 * A rule from a before/after pair without a model: shorter sentences, a dropped pleasantry
 * opener, a much shorter text, a new sign-off, dropped exclamation marks or emoji. Up to two
 * points joined with a semicolon; null when nothing clear changed.
 */
export function heuristicRule(before: string, after: string): { rule: string; reason: string } | null {
  const points: string[] = [];
  const reasons: string[] = [];
  const beforeSentences = sentences(before);
  const afterSentences = sentences(after);
  const opener = beforeSentences[0] ?? "";
  if (opener && PLEASANTRY_RE.test(opener) && !afterSentences.some((s) => s === opener)) {
    const quoted = opener.replace(/[.!?,]+$/, "");
    points.push(`never open with "${quoted.length > 60 ? `${quoted.slice(0, 57)}…` : quoted}"`);
    reasons.push("you removed the opening pleasantry");
  }
  const avgB = avgSentenceWords(before);
  const avgA = avgSentenceWords(after);
  if (avgB > 0 && avgA > 0 && avgA <= avgB * 0.75 && avgB - avgA >= 3) {
    points.push(`keep sentences short (around ${Math.max(5, Math.round(avgA))} words)`);
    reasons.push(`average sentence went from ${Math.round(avgB)} to ${Math.round(avgA)} words`);
  }
  if (points.length < 2 && after.length > 0 && after.length <= before.length * 0.65 && before.length > 200) {
    points.push("be brief — cut anything that doesn't move the message forward");
    reasons.push(`you cut it from ${before.length} to ${after.length} characters`);
  }
  if (points.length < 2) {
    const endB = lastLines(before, 2);
    const endA = lastLines(after, 2);
    const signoff = endA.match(/\b(cheers|thanks|thank you|best|regards|warmly|talk soon|speak soon|all the best)\b[^\n]{0,40}$/i);
    if (signoff && !endB.toLowerCase().includes(signoff[0].toLowerCase())) {
      points.push(`sign off with "${signoff[0].trim()}"`);
      reasons.push("you changed the sign-off");
    }
  }
  if (points.length < 2 && (before.match(/!/g) ?? []).length >= 2 && !(after.match(/!/g) ?? []).length) {
    points.push("no exclamation marks");
    reasons.push("you removed every exclamation mark");
  }
  if (points.length < 2 && /[\u{1F300}-\u{1FAFF}]/u.test(before) && !/[\u{1F300}-\u{1FAFF}]/u.test(after)) {
    points.push("no emoji");
    reasons.push("you removed the emoji");
  }
  if (!points.length) return null;
  const rule = points.slice(0, 2).join("; ");
  return { rule: rule[0].toUpperCase() + rule.slice(1), reason: `${reasons.slice(0, 2).join("; ")}.`.replace(/^./, (c) => c.toUpperCase()) };
}

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** Whether the guide already contains this rule (case/punctuation-insensitive). */
export function guideHasRule(content: string, rule: string): boolean {
  const r = norm(rule);
  return !!r && norm(content).includes(r);
}

/** Appends a rule as a bullet under LEARNED_HEADING (created at the end if missing). */
export function mergeVoiceRule(content: string, rule: string): string {
  const text = (content ?? "").replace(/\s+$/, "");
  const bullet = `- ${normalizeRule(rule)}`;
  if (guideHasRule(text, rule)) return text;
  const lines = text ? text.split("\n") : [];
  const h = lines.findIndex((l) => l.trim() === LEARNED_HEADING);
  if (h === -1) return text ? `${text}\n\n${LEARNED_HEADING}\n${bullet}` : `${LEARNED_HEADING}\n${bullet}`;
  let end = h + 1;
  while (end < lines.length && !/^#{1,6}\s/.test(lines[end])) end++;
  // Insert after the section's last non-blank line.
  let at = end;
  while (at > h + 1 && !lines[at - 1].trim()) at--;
  lines.splice(at, 0, bullet);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------------------
// Versions
// ---------------------------------------------------------------------------------------

export function isVersionSource(v: unknown): v is VoiceVersionSource {
  return typeof v === "string" && (VERSION_SOURCES as readonly string[]).includes(v);
}

export function versionNote(raw: unknown, fallback: string): string {
  const s = typeof raw === "string" ? raw.replace(/\s+/g, " ").trim() : "";
  return (s || fallback).slice(0, 200);
}

/** Lines added/removed between two versions, for the changelog ("+3 −1"). */
export function changeStats(before: string, after: string): { added: number; removed: number } {
  const d = lineDiff(before, after);
  return { added: d.filter((l) => l.type === "add").length, removed: d.filter((l) => l.type === "del").length };
}
