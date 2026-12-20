// MCP tools for user preference memory — how the user likes commit messages, PR titles/bodies,
// final summaries and tone written (src/lib/user-preferences.ts). Same service layer
// (src/lib/user-preferences-store.ts) as Settings → Preferences and /api/v1/preferences. The
// in-app assistant runs these too (as the signed-in user), so it can honour and save a
// preference the user states in chat. MCP tokens have no account: they use the "local" profile.
import { McpToolError, type McpToolDefinition } from "./protocol";
import { MAX_PREFERENCE_CHARS, MAX_PREFERENCE_TOKEN_BUDGET, PREFERENCE_CATEGORIES } from "@/lib/user-preferences";
import {
  addUserPreference,
  deleteUserPreference,
  getPreferenceProfile,
  updatePreferenceSettings,
  updateUserPreference,
  type PreferenceServiceResult,
} from "@/lib/user-preferences-store";

type Ctx = { createdByUserId?: string | null };
type Tool = McpToolDefinition<unknown>;

function unwrap<T>(result: PreferenceServiceResult<T>): T {
  if (!result.ok) throw new McpToolError(`${result.message}${result.code === "not_found" ? " Use list_user_preferences to see the ids." : ""}`);
  return result.value;
}

const userOf = (ctx: unknown): string | null => ((ctx ?? {}) as Ctx).createdByUserId ?? null;

const FIELD_PROPS = {
  text: { type: "string", description: `One short imperative sentence (≤ ${MAX_PREFERENCE_CHARS} chars) about style that applies to every future task, e.g. "Keep the final summary under 5 bullet points."` },
  category: {
    type: "string",
    enum: [...PREFERENCE_CATEGORIES],
    description: "commit = commit messages, pr = PR title/body, summary = the final summary, tone = voice/wording, general = things to always/never include. Guessed from the text when omitted.",
  },
};

const listUserPreferencesTool: Tool = {
  name: "list_user_preferences",
  title: "List the user's output preferences",
  access: "read",
  annotations: { readOnlyHint: true },
  description:
    "The user's style profile: how they like commit messages, PR titles/bodies, final summaries and tone written, and " +
    "things to always/never include (style only — code facts are repo memory). Learned in the background from review " +
    "feedback about style, task messages stating a standing preference and PR titles/descriptions they edited, plus any " +
    "added by hand. At most maxPreferences; the relevant ones are added to each task's prompt within tokenBudget. " +
    "Follow these in your own replies too. enabled=false means nothing is learned or injected.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  async handler(_args, ctx) {
    return unwrap(await getPreferenceProfile(userOf(ctx)));
  },
};

const addUserPreferenceTool: Tool = {
  name: "add_user_preference",
  title: "Save an output preference",
  access: "write",
  annotations: { destructiveHint: false, idempotentHint: true },
  description:
    "Saves a standing style preference the user stated (\"always keep summaries short\", \"use conventional commits\"). " +
    "A re-statement merges into the existing one; an older conflicting preference is replaced (returned in `replaced`). " +
    "Only for style/format/tone that applies to all future tasks — not one-off instructions or facts about code.",
  inputSchema: { type: "object", properties: FIELD_PROPS, required: ["text"], additionalProperties: false },
  async handler(args, ctx) {
    return { saved: true, ...unwrap(await addUserPreference(userOf(ctx), args)) };
  },
};

const updateUserPreferenceTool: Tool = {
  name: "update_user_preference",
  title: "Edit an output preference, or switch preferences on/off",
  access: "write",
  annotations: { destructiveHint: false, idempotentHint: true },
  description:
    "With `id`: edits that preference's text or category. Without `id`: changes the profile settings — `enabled` " +
    `(off = nothing learned or injected) and/or \`tokenBudget\` (0–${MAX_PREFERENCE_TOKEN_BUDGET} tokens per task, global).`,
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Preference id (from list_user_preferences)." },
      ...FIELD_PROPS,
      enabled: { type: "boolean", description: "Without id: learn and inject preferences." },
      tokenBudget: { type: "number", minimum: 0, maximum: MAX_PREFERENCE_TOKEN_BUDGET, description: "Without id: the injected section's token cap." },
    },
    additionalProperties: false,
  },
  async handler(args, ctx) {
    const { id, enabled, tokenBudget, ...fields } = args as Record<string, unknown>;
    if (id !== undefined) return { updated: true, preference: unwrap(await updateUserPreference(userOf(ctx), id, fields)) };
    if (enabled === undefined && tokenBudget === undefined) throw new McpToolError("Pass an id (to edit a preference) or enabled / tokenBudget.");
    return { updated: true, ...unwrap(await updatePreferenceSettings(userOf(ctx), { enabled, tokenBudget })) };
  },
};

const deleteUserPreferenceTool: Tool = {
  name: "delete_user_preference",
  title: "Delete an output preference",
  access: "write",
  annotations: { destructiveHint: true, idempotentHint: true },
  description: "Deletes one preference permanently (by id, from list_user_preferences). Confirm with the user first.",
  inputSchema: { type: "object", properties: { id: { type: "string", description: "Preference id." } }, required: ["id"], additionalProperties: false },
  async handler(args, ctx) {
    return { deleted: true, ...unwrap(await deleteUserPreference(userOf(ctx), args.id)) };
  },
};

export const PREFERENCE_TOOLS: Tool[] = [listUserPreferencesTool, addUserPreferenceTool, updateUserPreferenceTool, deleteUserPreferenceTool];
