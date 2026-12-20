// MCP tools for rule suggestions — repeated request-changes feedback grouped into a suggested
// permanent rule (src/lib/rule-suggestions.ts). Same service layer
// (src/lib/rule-suggestions-store.ts) as the Suggestions page and /api/v1/suggestions.
import { McpToolError, type McpToolDefinition } from "./protocol";
import {
  DEFAULT_SNOOZE_DAYS,
  MAX_SNOOZE_DAYS,
  MAX_SUGGESTION_THRESHOLD,
  MIN_SUGGESTION_THRESHOLD,
  SUGGESTION_DESTINATIONS,
  SUGGESTION_VIEWS,
} from "@/lib/rule-suggestions";
import {
  acceptSuggestion,
  dismissSuggestion,
  listSuggestions,
  snoozeSuggestion,
  updateSuggestionSettings,
  type SuggestionServiceResult,
} from "@/lib/rule-suggestions-store";

type Ctx = { createdByUserId?: string | null };
type Tool = McpToolDefinition<unknown>;

function unwrap<T>(result: SuggestionServiceResult<T>): T {
  if (!result.ok) throw new McpToolError(`${result.message}${result.code === "not_found" ? " Use list_rule_suggestions to see the ids." : ""}`);
  return result.value;
}

const userOf = (ctx: unknown): string | null => ((ctx ?? {}) as Ctx).createdByUserId ?? null;

const listRuleSuggestionsTool: Tool = {
  name: "list_rule_suggestions",
  title: "List suggested rules from repeated review feedback",
  access: "read",
  annotations: { readOnlyHint: true },
  description:
    "When the same request-changes feedback comes up on `threshold` different tasks (default 3), it is suggested as a " +
    "permanent rule: a drafted one-line rule, the original comments (with task ids) and a recommended destination — " +
    "repo_context (one repo's default context), skill (a new or existing Skills Library skill) or preference (the " +
    "user's output-style preferences). Defaults to pending suggestions; status=snoozed/accepted/dismissed/all for others.",
  inputSchema: {
    type: "object",
    properties: {
      status: { type: "string", enum: [...SUGGESTION_VIEWS], description: "Which suggestions (default pending)." },
      limit: { type: "number", minimum: 1, maximum: 100, description: "At most this many (default 50)." },
    },
    additionalProperties: false,
  },
  async handler(args) {
    return unwrap(await listSuggestions(args as Record<string, unknown>));
  },
};

const acceptRuleSuggestionTool: Tool = {
  name: "accept_rule_suggestion",
  title: "Accept a suggested rule",
  access: "write",
  annotations: { destructiveHint: false, idempotentHint: false },
  description:
    "Applies a suggestion so agents follow it from now on: the rule (optionally edited — keep it one short imperative " +
    "sentence) is merged into the destination without duplicating an existing line. repo_context appends to a saved " +
    "repo's default context (returns a warning when it grows large — it is sent with every task); skill appends to an " +
    "existing manual skill or creates a new one (Git-synced skills are read-only); preference saves a user preference. " +
    "Omitted fields use the recommendation. Confirm the wording and destination with the user first.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Suggestion id (from list_rule_suggestions)." },
      rule: { type: "string", description: "The rule text, edited. Defaults to the drafted rule." },
      destination: { type: "string", enum: [...SUGGESTION_DESTINATIONS], description: "Where to write it. Defaults to the recommended one." },
      repoUrl: { type: "string", description: "repo_context: the saved repository's URL." },
      skillName: { type: "string", description: "skill: an existing skill to append to, or the new skill's name." },
      skillDescription: { type: "string", description: "skill (new): its description. Defaults to the rule." },
    },
    required: ["id"],
    additionalProperties: false,
  },
  async handler(args, ctx) {
    const { id, ...body } = args as Record<string, unknown>;
    return { accepted: true, ...unwrap(await acceptSuggestion(id, body, userOf(ctx))) };
  },
};

const dismissRuleSuggestionTool: Tool = {
  name: "dismiss_rule_suggestion",
  title: "Dismiss a suggested rule",
  access: "write",
  annotations: { destructiveHint: false, idempotentHint: true },
  description:
    "Dismisses a suggestion: that feedback group isn't suggested again unless it grows a lot (to double its size, and " +
    "at least 3 more tasks).",
  inputSchema: { type: "object", properties: { id: { type: "string", description: "Suggestion id." } }, required: ["id"], additionalProperties: false },
  async handler(args) {
    return { dismissed: true, suggestion: unwrap(await dismissSuggestion(args.id)) };
  },
};

const snoozeRuleSuggestionTool: Tool = {
  name: "snooze_rule_suggestion",
  title: "Snooze a suggested rule, or change suggestion settings",
  access: "write",
  annotations: { destructiveHint: false, idempotentHint: true },
  description:
    `With \`id\`: hides that suggestion for \`days\` (default ${DEFAULT_SNOOZE_DAYS}, max ${MAX_SNOOZE_DAYS}). Without \`id\`: ` +
    `changes the settings — \`enabled\` (off = no feedback recorded, nothing suggested) and/or \`threshold\` (distinct ` +
    `tasks before a suggestion, ${MIN_SUGGESTION_THRESHOLD}–${MAX_SUGGESTION_THRESHOLD}).`,
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Suggestion id." },
      days: { type: "number", minimum: 1, maximum: MAX_SNOOZE_DAYS, description: "With id: snooze length in days." },
      enabled: { type: "boolean", description: "Without id: record feedback and suggest rules." },
      threshold: { type: "number", minimum: MIN_SUGGESTION_THRESHOLD, maximum: MAX_SUGGESTION_THRESHOLD, description: "Without id: tasks with similar feedback before a suggestion." },
    },
    additionalProperties: false,
  },
  async handler(args) {
    const { id, days, enabled, threshold } = args as Record<string, unknown>;
    if (id !== undefined) return { snoozed: true, suggestion: unwrap(await snoozeSuggestion(id, { days })) };
    if (enabled === undefined && threshold === undefined) throw new McpToolError("Pass an id (to snooze a suggestion) or enabled / threshold.");
    return { updated: true, settings: unwrap(await updateSuggestionSettings({ enabled, threshold })) };
  },
};

export const SUGGESTION_TOOLS: Tool[] = [listRuleSuggestionsTool, acceptRuleSuggestionTool, dismissRuleSuggestionTool, snoozeRuleSuggestionTool];
