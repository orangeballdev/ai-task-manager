// Voice — the DB half (pure rules in voice.ts). The Voice skill is an ordinary Skills Library
// row marked `builtIn: "voice"`, so every change goes through skills-store.ts (which refuses to
// delete or rename it and records a SkillVersion per change). Shared by /api/voice*, the MCP
// voice tools, the Inbox (`voice_rule` items) and the worker (resolveVoiceForTask()).
import { prisma } from "./db";
import { publicSkill, type SkillRecord } from "./skills";
import { updateSkill, type Db } from "./skills-store";
import {
  EXTERNAL_COMMS_LABEL,
  NO_VOICE_LABEL,
  VOICE_AUTO_INCLUDE_SETTING_KEY,
  VOICE_ONBOARDING_SETTING_KEY,
  VOICE_QUESTIONS,
  VOICE_SKILL_DESCRIPTION,
  VOICE_SKILL_KEY,
  VOICE_SKILL_NAME,
  DRAFT_SYSTEM_PROMPT,
  LEARN_SYSTEM_PROMPT,
  buildDraftInput,
  buildLearnInput,
  buildVoicePromptSection,
  changeStats,
  describeVoiceDecision,
  fallbackVoiceDraft,
  guideHasRule,
  heuristicRule,
  isVersionSource,
  mergeVoiceRule,
  normalizeDraft,
  normalizeRule,
  parseLabels,
  parseLearnInput,
  parseLearnReply,
  parseOnboardingInput,
  versionNote,
  voiceDecision,
  voiceSize,
  MIN_SAMPLES,
  MAX_SAMPLES,
  type OnboardingInput,
  type VoiceDecision,
  type VoiceSize,
} from "./voice";

export type VoiceResult<T> = { ok: true; value: T } | { ok: false; status: number; error: string };
const fail = (status: number, error: string): VoiceResult<never> => ({ ok: false, status, error });

/** One model call (system + user message → text). Null when no provider is usable. */
export type VoiceModel = (system: string, user: string, feature: string, maxOutputTokens: number) => Promise<{ text: string; model: string } | null>;

// ---------------------------------------------------------------------------------------
// The skill
// ---------------------------------------------------------------------------------------

/**
 * The Voice skill row, created empty on first use. A manual skill already named "voice" is
 * adopted (its text kept); if a Git skill holds the name, the built-in one is "voice-builtin".
 */
export async function ensureVoiceSkill(db: Db = prisma): Promise<SkillRecord> {
  const existing = await db.skill.findUnique({ where: { builtIn: VOICE_SKILL_KEY } });
  if (existing) return existing;
  const named = await db.skill.findUnique({ where: { name: VOICE_SKILL_NAME } });
  try {
    if (named && named.source !== "git") return await db.skill.update({ where: { id: named.id }, data: { builtIn: VOICE_SKILL_KEY } });
    const name = named ? `${VOICE_SKILL_NAME}-builtin` : VOICE_SKILL_NAME;
    return await db.skill.create({ data: { name, description: VOICE_SKILL_DESCRIPTION, content: "", source: "manual", builtIn: VOICE_SKILL_KEY } });
  } catch (err) {
    // Two requests raced to create it: the other one won.
    const row = await db.skill.findUnique({ where: { builtIn: VOICE_SKILL_KEY } });
    if (row) return row;
    throw err;
  }
}

export async function getAutoInclude(db: Db = prisma): Promise<boolean> {
  const row = await db.setting.findUnique({ where: { key: VOICE_AUTO_INCLUDE_SETTING_KEY } });
  return row?.value !== "false";
}

export async function setAutoInclude(value: boolean, db: Db = prisma): Promise<void> {
  await db.setting.upsert({ where: { key: VOICE_AUTO_INCLUDE_SETTING_KEY }, create: { key: VOICE_AUTO_INCLUDE_SETTING_KEY, value: String(value) }, update: { value: String(value) } });
}

async function loadOnboarding(db: Db): Promise<OnboardingInput | null> {
  const row = await db.setting.findUnique({ where: { key: VOICE_ONBOARDING_SETTING_KEY } });
  if (!row) return null;
  try {
    const v = JSON.parse(row.value);
    const parsed = parseOnboardingInput(v);
    return parsed.ok ? { answers: parsed.value.answers, samples: parsed.value.samples } : null;
  } catch {
    return null;
  }
}

export interface PublicVoiceVersion {
  version: number;
  note: string;
  source: string;
  createdAt: string;
  chars: number;
  added: number;
  removed: number;
  current: boolean;
  content: string;
  description: string;
}

export interface PublicVoice {
  skill: ReturnType<typeof publicSkill>;
  size: VoiceSize;
  configured: boolean;
  version: number;
  autoInclude: boolean;
  labels: { optIn: string; optOut: string };
  versions: PublicVoiceVersion[];
  pendingSuggestions: number;
  onboarding: OnboardingInput | null;
}

export async function getVoice(opts: { versions?: number } = {}, db: Db = prisma): Promise<PublicVoice> {
  const skill = await ensureVoiceSkill(db);
  const limit = opts.versions ?? 50;
  const rows: { version: number; note: string; source: string; createdAt: Date; content: string; description: string }[] =
    await db.skillVersion.findMany({ where: { skillId: skill.id }, orderBy: { version: "desc" }, take: limit + 1 });
  const versions = rows.slice(0, limit).map((r, i) => {
    const prev = rows[i + 1];
    const stats = changeStats(prev?.content ?? "", r.content);
    return {
      version: r.version,
      note: r.note,
      source: r.source,
      createdAt: r.createdAt.toISOString(),
      chars: r.content.length,
      ...stats,
      current: i === 0 && r.content === skill.content,
      content: r.content,
      description: r.description,
    };
  });
  return {
    skill: publicSkill(skill),
    size: voiceSize(skill.content),
    configured: !!skill.content.trim(),
    version: rows[0]?.version ?? 0,
    autoInclude: await getAutoInclude(db),
    labels: { optIn: EXTERNAL_COMMS_LABEL, optOut: NO_VOICE_LABEL },
    versions,
    pendingSuggestions: await db.voiceSuggestion.count({ where: { status: "pending" } }),
    onboarding: await loadOnboarding(db),
  };
}

/** Saves the skill's text (a new version). `source` labels it in the changelog. */
export async function saveVoice(body: unknown, db: Db = prisma): Promise<VoiceResult<PublicVoice>> {
  if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "Expected a JSON object.");
  const b = body as Record<string, unknown>;
  if (typeof b.autoInclude === "boolean") await setAutoInclude(b.autoInclude, db);
  if (b.content === undefined && b.description === undefined) {
    if (typeof b.autoInclude === "boolean") return { ok: true, value: await getVoice({}, db) };
    return fail(400, "Pass content (and optionally note), description or autoInclude.");
  }
  const skill = await ensureVoiceSkill(db);
  const source = isVersionSource(b.source) && b.source !== "rollback" && b.source !== "learned" ? b.source : "edit";
  const fields: Record<string, unknown> = {};
  if (b.content !== undefined) fields.content = typeof b.content === "string" ? b.content.trim() : b.content;
  if (b.description !== undefined) fields.description = b.description;
  const r = await updateSkill(skill.id, fields, db, { source, note: versionNote(b.note, source === "onboarding" ? "Onboarding" : "Edited") });
  if (!r.ok) return fail(r.status, r.error);
  return { ok: true, value: await getVoice({}, db) };
}

export async function rollbackVoice(versionArg: unknown, db: Db = prisma): Promise<VoiceResult<PublicVoice>> {
  const version = Number(versionArg);
  if (!Number.isInteger(version) || version < 1) return fail(400, "version must be a version number from the history.");
  const skill = await ensureVoiceSkill(db);
  const row = await db.skillVersion.findUnique({ where: { skillId_version: { skillId: skill.id, version } } });
  if (!row) return fail(404, `There is no version ${version}.`);
  if (row.content === skill.content && row.description === skill.description) return fail(409, `Version ${version} is what the skill says now.`);
  const r = await updateSkill(skill.id, { content: row.content, description: row.description }, db, { source: "rollback", note: `Rolled back to v${version}` });
  if (!r.ok) return fail(r.status, r.error);
  return { ok: true, value: await getVoice({}, db) };
}

// ---------------------------------------------------------------------------------------
// Onboarding
// ---------------------------------------------------------------------------------------

export function onboardingGuide() {
  return {
    questions: VOICE_QUESTIONS,
    samples: { min: MIN_SAMPLES, max: MAX_SAMPLES, ask: `Paste ${MIN_SAMPLES}–${MAX_SAMPLES} things you've written and liked — emails, posts, replies. Remove anything private.` },
    instructions:
      "Ask the user the questions one or two at a time (skip any they don't care about), then ask for the writing samples. " +
      "Call draft_voice_skill with { answers: { <question id>: answer }, samples: [...] } to get a draft, show it to the user, " +
      "apply their tweaks, then save it with draft_voice_skill save: true (or update_voice with the edited text).",
  };
}

export interface VoiceDraft {
  content: string;
  size: VoiceSize;
  warnings: string[];
  /** Model that drafted it; null = laid out from the answers without a model. */
  model: string | null;
  saved: boolean;
  version: number | null;
}

/** Drafts the guide from answers + samples (model, else a template); `save` stores it as a version. */
export async function draftVoice(body: unknown, model: VoiceModel | null, db: Db = prisma): Promise<VoiceResult<VoiceDraft>> {
  const parsed = parseOnboardingInput(body);
  if (!parsed.ok) return fail(400, parsed.error);
  const input = { answers: parsed.value.answers, samples: parsed.value.samples };
  await db.setting.upsert({
    where: { key: VOICE_ONBOARDING_SETTING_KEY },
    create: { key: VOICE_ONBOARDING_SETTING_KEY, value: JSON.stringify(input) },
    update: { value: JSON.stringify(input) },
  });
  const warnings = [...parsed.value.warnings];
  let content = "";
  let usedModel: string | null = null;
  if (model) {
    try {
      const r = await model(DRAFT_SYSTEM_PROMPT, buildDraftInput(input), "voice-draft", 1500);
      if (r?.text) {
        content = normalizeDraft(r.text);
        usedModel = r.model;
      }
    } catch (err) {
      warnings.push(`The model couldn't draft it (${err instanceof Error ? err.message : String(err)}), so it's laid out from your answers.`);
    }
  }
  if (!content) {
    content = fallbackVoiceDraft(input);
    if (!model) warnings.push("No AI provider is set up, so the draft is laid out from your answers — edit it before saving.");
  }
  const size = voiceSize(content);
  if (size.warning) warnings.push(size.warning);
  const b = body as Record<string, unknown>;
  if (b.save === true) {
    const saved = await saveVoice({ content, source: "onboarding", note: "Onboarding" }, db);
    if (!saved.ok) return saved;
    return { ok: true, value: { content, size, warnings, model: usedModel, saved: true, version: saved.value.version } };
  }
  return { ok: true, value: { content, size, warnings, model: usedModel, saved: false, version: null } };
}

// ---------------------------------------------------------------------------------------
// Learning from edits
// ---------------------------------------------------------------------------------------

export interface PublicVoiceSuggestion {
  id: string;
  status: string;
  origin: string;
  taskId: string | null;
  rule: string;
  reason: string | null;
  before: string | null;
  after: string | null;
  feedback: string | null;
  baseVersion: number;
  model: string | null;
  createdAt: string;
  decidedAt: string | null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function serializeSuggestion(s: any): PublicVoiceSuggestion {
  return {
    id: s.id,
    status: s.status,
    origin: s.origin,
    taskId: s.taskId ?? null,
    rule: s.rule,
    reason: s.reason ?? null,
    before: s.before ?? null,
    after: s.after ?? null,
    feedback: s.feedback ?? null,
    baseVersion: s.baseVersion ?? 0,
    model: s.model ?? null,
    createdAt: new Date(s.createdAt).toISOString(),
    decidedAt: s.decidedAt ? new Date(s.decidedAt).toISOString() : null,
  };
}

export type LearnOutcome =
  | { proposed: true; suggestion: PublicVoiceSuggestion; preview: string }
  | { proposed: false; reason: string };

/**
 * Turns an edit (before/after) or feedback into ONE proposed rule, queued for approval in the
 * Inbox. The model decides when there is one; without a model only a before/after pair can be
 * learned from (heuristicRule()). Nothing is saved to the skill until approved.
 */
export async function proposeVoiceRule(body: unknown, model: VoiceModel | null, opts: { origin?: "edit" | "feedback" } = {}, db: Db = prisma): Promise<VoiceResult<LearnOutcome>> {
  const parsed = parseLearnInput(body);
  if (!parsed.ok) return fail(400, parsed.error);
  const input = parsed.value;
  const skill = await ensureVoiceSkill(db);
  let rule: string | null = null;
  let reason: string | null = null;
  let usedModel: string | null = null;
  let modelAnswered = false;
  if (model) {
    try {
      const r = await model(LEARN_SYSTEM_PROMPT, buildLearnInput(input, skill.content), "voice-learn", 300);
      const reply = r ? parseLearnReply(r.text) : undefined;
      if (reply) {
        modelAnswered = true;
        rule = reply.rule;
        reason = reply.reason;
        usedModel = r!.model;
      }
    } catch (err) {
      console.error("Voice: model call for a learned rule failed, falling back:", err);
    }
  }
  if (!modelAnswered && input.before !== null && input.after !== null) {
    const h = heuristicRule(input.before, input.after);
    if (h) ({ rule, reason } = h);
  }
  rule = rule ? normalizeRule(rule) : null;
  if (!rule) return { ok: true, value: { proposed: false, reason: modelAnswered ? (reason ?? "The change doesn't say anything reusable about your writing style.") : "No clear style change found in the edit." } };
  if (guideHasRule(skill.content, rule)) return { ok: true, value: { proposed: false, reason: `The Voice skill already says this: "${rule}".` } };
  const dupe = await db.voiceSuggestion.findFirst({ where: { status: "pending", rule } });
  if (dupe) return { ok: true, value: { proposed: true, suggestion: serializeSuggestion(dupe), preview: mergeVoiceRule(skill.content, rule) } };
  const last: { version: number } | null = await db.skillVersion.findFirst({ where: { skillId: skill.id }, orderBy: { version: "desc" }, select: { version: true } });
  const row = await db.voiceSuggestion.create({
    data: {
      origin: opts.origin ?? (input.before !== null && input.after !== null ? "edit" : "feedback"),
      taskId: input.taskId,
      rule,
      reason,
      before: input.before,
      after: input.after,
      feedback: input.feedback,
      baseVersion: last?.version ?? 0,
      model: usedModel,
    },
  });
  return { ok: true, value: { proposed: true, suggestion: serializeSuggestion(row), preview: mergeVoiceRule(skill.content, rule) } };
}

export async function listVoiceSuggestions(status: string | null = "pending", db: Db = prisma): Promise<PublicVoiceSuggestion[]> {
  const rows = await db.voiceSuggestion.findMany({ where: status ? { status } : undefined, orderBy: { createdAt: "desc" }, take: 100 });
  return rows.map(serializeSuggestion);
}

/** Pending suggestions plus the current guide (the Inbox's voice_rule items). */
export async function loadPendingVoiceSuggestions(db: Db = prisma): Promise<{ suggestions: PublicVoiceSuggestion[]; content: string; taskTitles: Map<string, string> }> {
  const suggestions = await listVoiceSuggestions("pending", db);
  if (!suggestions.length) return { suggestions, content: "", taskTitles: new Map() };
  const skill = await ensureVoiceSkill(db);
  const ids = [...new Set(suggestions.map((s) => s.taskId).filter((x): x is string => !!x))];
  const tasks: { id: string; title: string }[] = ids.length ? await db.task.findMany({ where: { id: { in: ids } }, select: { id: true, title: true } }) : [];
  return { suggestions, content: skill.content, taskTitles: new Map(tasks.map((t) => [t.id, t.title])) };
}

/** Approve: merges the rule (or the edited `ruleOverride`) into the skill as a new version. */
export async function approveVoiceSuggestion(id: string, ruleOverride: string | null = null, db: Db = prisma): Promise<VoiceResult<{ rule: string; version: number; size: VoiceSize }>> {
  const s = await db.voiceSuggestion.findUnique({ where: { id } });
  if (!s) return fail(404, "Suggestion not found.");
  if (s.status !== "pending") return fail(409, `This suggestion was already ${s.status}.`);
  const rule = normalizeRule(ruleOverride ?? s.rule);
  if (!rule) return fail(400, "The rule is empty.");
  const skill = await ensureVoiceSkill(db);
  // Claim it first so a double click doesn't merge it twice.
  const claimed = await db.voiceSuggestion.updateMany({ where: { id, status: "pending" }, data: { status: "approved", decidedAt: new Date(), rule } });
  if (claimed.count === 0) return fail(409, "This suggestion was already decided.");
  const merged = mergeVoiceRule(skill.content, rule);
  if (merged !== skill.content) {
    const r = await updateSkill(skill.id, { content: merged }, db, { source: "learned", note: `Learned: ${rule}` });
    if (!r.ok) {
      await db.voiceSuggestion.update({ where: { id }, data: { status: "pending", decidedAt: null } });
      return fail(r.status, r.error);
    }
  }
  const v = await getVoice({ versions: 1 }, db);
  return { ok: true, value: { rule, version: v.version, size: v.size } };
}

export async function dismissVoiceSuggestion(id: string, db: Db = prisma): Promise<VoiceResult<{ id: string }>> {
  const claimed = await db.voiceSuggestion.updateMany({ where: { id, status: "pending" }, data: { status: "dismissed", decidedAt: new Date() } });
  if (claimed.count === 0) {
    const exists = await db.voiceSuggestion.findUnique({ where: { id } });
    return fail(exists ? 409 : 404, exists ? `This suggestion was already ${exists.status}.` : "Suggestion not found.");
  }
  return { ok: true, value: { id } };
}

// ---------------------------------------------------------------------------------------
// Tasks
// ---------------------------------------------------------------------------------------

export interface TaskVoice {
  decision: VoiceDecision;
  /** Prompt section ("" when not included). */
  promptSection: string;
  /** Log line ("" when there's nothing to say). */
  logLine: string;
}

/**
 * Whether a task gets the Voice skill, and its prompt section. When it was detected rather
 * than labelled, the task is labelled EXTERNAL_COMMS_LABEL so the choice shows on the task (and
 * request-changes feedback on it can teach the voice); removing the label and adding
 * NO_VOICE_LABEL opts out.
 */
export async function resolveVoiceForTask(
  task: { id: string; title: string; description: string; workload: string | null; labels: string | null },
  db: Db = prisma,
): Promise<TaskVoice> {
  const skill = await ensureVoiceSkill(db);
  const decision = voiceDecision({ ...task, autoInclude: await getAutoInclude(db), voiceContent: skill.content });
  if (decision.addLabel) {
    const labels = parseLabels(task.labels);
    await db.task.update({ where: { id: task.id }, data: { labels: JSON.stringify([...labels, EXTERNAL_COMMS_LABEL]) } });
  }
  return {
    decision,
    promptSection: decision.include ? buildVoicePromptSection(skill.content) : "",
    logLine: describeVoiceDecision(decision),
  };
}

export { taskUsesVoice } from "./voice";
