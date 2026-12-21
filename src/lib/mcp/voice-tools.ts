// MCP tools for the built-in Voice skill (src/lib/voice.ts): read it, run the onboarding
// (questions → samples → draft → save), edit it, roll it back, and teach it from an edit. They
// go through src/lib/voice-store.ts — the same functions behind /api/voice* and the Voice page.
// Learned rules are only proposed: they wait in the Inbox (voice_rule items, decide_inbox_item).
import { McpToolError, argString, type McpToolDefinition } from "./protocol";
import { draftVoice, getVoice, onboardingGuide, proposeVoiceRule, rollbackVoice, saveVoice, type VoiceResult } from "@/lib/voice-store";
import { voiceModel } from "@/lib/voice-runtime";
import { VOICE_QUESTIONS } from "@/lib/voice";

type Tool = McpToolDefinition<unknown>;

function unwrap<T>(r: VoiceResult<T>): T {
  if (!r.ok) throw new McpToolError(r.error);
  return r.value;
}

/** The voice without every version's full text (that's what rollback restores, not what a client needs). */
function brief(v: Awaited<ReturnType<typeof getVoice>>, withVersionContent = false) {
  return {
    name: v.skill.name,
    content: v.skill.content,
    configured: v.configured,
    version: v.version,
    size: v.size,
    autoInclude: v.autoInclude,
    labels: v.labels,
    pendingSuggestions: v.pendingSuggestions,
    versions: v.versions.map(({ content, description, ...rest }) => (withVersionContent ? { ...rest, content, description } : rest)),
  };
}

const getVoiceTool: Tool = {
  name: "get_voice",
  title: "Get the Voice skill",
  access: "read",
  annotations: { readOnlyHint: true },
  description:
    "The user's built-in Voice skill: a short guide to how they write (tone, structure, sign-offs, phrases to use/avoid). It is " +
    "added automatically to tasks that write external communication — tasks labelled `external-comms`, or detected and then " +
    "labelled; `no-voice` opts a task out. Returns the text, its size against the ~1 page limit (with a warning past it), the " +
    "version history (changelog) and how many learned rules wait in the Inbox. Use it whenever you write as the user.",
  inputSchema: {
    type: "object",
    properties: { includeVersionContent: { type: "boolean", description: "Include each version's full text (to compare before rolling back)." } },
    additionalProperties: false,
  },
  async handler(args) {
    return brief(await getVoice(), args.includeVersionContent === true);
  },
};

const startOnboardingTool: Tool = {
  name: "start_voice_onboarding",
  title: "Start Voice onboarding",
  access: "read",
  annotations: { readOnlyHint: true },
  description:
    "The guided setup for the Voice skill: returns ~10 questions (tone, formality, length, openers, sign-offs, phrases to use " +
    "and avoid, formatting) and how many writing samples to request (3–5). Ask the user the questions conversationally, " +
    "collect the samples, then call draft_voice_skill.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  async handler() {
    const v = await getVoice({ versions: 1 });
    return { ...onboardingGuide(), current: { configured: v.configured, version: v.version, previousAnswers: v.onboarding } };
  },
};

const answersSchema = {
  type: "object",
  description: `Answers keyed by question id (${VOICE_QUESTIONS.map((q) => q.id).join(", ")}); skip any the user didn't answer.`,
  properties: Object.fromEntries(VOICE_QUESTIONS.map((q) => [q.id, { type: "string", description: q.question }])),
  additionalProperties: false,
};

const draftTool: Tool = {
  name: "draft_voice_skill",
  title: "Draft the Voice skill",
  access: "write",
  description:
    "Drafts the Voice skill from onboarding answers and 3–5 writing samples (on the light model; laid out from the answers " +
    "if no provider is set up). Returns the draft, its size and warnings. With save: true it is saved as a new version " +
    "straight away; otherwise show it to the user and save the edited text with update_voice.",
  inputSchema: {
    type: "object",
    properties: {
      answers: answersSchema,
      samples: { type: "array", items: { type: "string" }, description: "3–5 pieces the user wrote (emails, posts, replies), at most 6,000 characters each." },
      save: { type: "boolean", description: "Save the draft as the Voice skill now." },
    },
    additionalProperties: false,
  },
  async handler(args) {
    return unwrap(await draftVoice(args, voiceModel()));
  },
};

const updateTool: Tool = {
  name: "update_voice",
  title: "Update the Voice skill",
  access: "write",
  annotations: { idempotentHint: true },
  description:
    "Replaces the Voice skill's text (a new version in its history, labelled with `note`) and/or turns automatic inclusion in " +
    "detected external-communication tasks on or off. Keep it to about one page; the result warns when it's longer.",
  inputSchema: {
    type: "object",
    properties: {
      content: { type: "string", description: "The whole new guide (markdown)." },
      note: { type: "string", description: "One line for the changelog, e.g. \"Shorter sign-offs\"." },
      autoInclude: { type: "boolean", description: "Add the voice to tasks detected as external communication (labels always work)." },
    },
    additionalProperties: false,
  },
  async handler(args) {
    if (args.content !== undefined && typeof args.content !== "string") throw new McpToolError("content must be a string.");
    return brief(unwrap(await saveVoice({ ...args, source: "edit" })));
  },
};

const rollbackTool: Tool = {
  name: "rollback_voice",
  title: "Roll back the Voice skill",
  access: "write",
  description: "Restores an earlier version of the Voice skill (see get_voice's versions). The restore is itself a new version, so it can be undone.",
  inputSchema: { type: "object", properties: { version: { type: "integer", minimum: 1 } }, required: ["version"], additionalProperties: false },
  async handler(args) {
    return brief(unwrap(await rollbackVoice(args.version)));
  },
};

const learnTool: Tool = {
  name: "learn_voice_from_edit",
  title: "Teach the Voice skill from an edit",
  access: "write",
  description:
    "When the user edits text written for them (or says how it should change), pass the text as written (`before`) and as " +
    "they changed it (`after`), and/or their `feedback`. The changes are diffed and turned into ONE concise rule (e.g. " +
    "\"Shorter sentences; never open with 'I hope this finds you well'\"), which is proposed in the Inbox — nothing is saved " +
    "until the user approves it (decide_inbox_item on the returned inbox id).",
  inputSchema: {
    type: "object",
    properties: {
      before: { type: "string", description: "The text as it was written." },
      after: { type: "string", description: "The user's edited version." },
      feedback: { type: "string", description: "What the user said about it (optional with before/after)." },
      taskId: { type: "string", description: "The task that wrote it, if any." },
    },
    additionalProperties: false,
  },
  async handler(args) {
    if (args.taskId !== undefined) argString(args, "taskId");
    const r = unwrap(await proposeVoiceRule(args, voiceModel()));
    if (!r.proposed) return r;
    return { ...r, inboxId: `voice_rule:${r.suggestion.id}` };
  },
};

export const VOICE_TOOLS: Tool[] = [getVoiceTool, startOnboardingTool, draftTool, updateTool, rollbackTool, learnTool];
