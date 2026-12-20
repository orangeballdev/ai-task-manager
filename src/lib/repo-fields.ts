// Descriptions of a saved repo's settings, shared by the REST API reference
// (src/lib/api-endpoints.ts) and the MCP repository tools' input schemas
// (src/lib/mcp/tools.ts), so both document the same fields the same way.
// Pure data — no I/O, safe to import from client components.
import { PRIORITY_LEVELS } from "./priority";
import { EFFORT_LEVELS, SMART_CHOICE } from "./effort";
import { CONNECTOR_TYPE_IDS } from "./connectors/registry";

const GIT_MODES = ["branch", "target", "main", "pr"] as const;

export interface RepoFieldSpec {
  name: string;
  /** Type label for the REST docs table. */
  type: string;
  /** JSON Schema for MCP tool input (always also accepts null = clear). */
  schema: Record<string, unknown>;
  description: string;
}

export const REPO_SETTING_FIELDS: RepoFieldSpec[] = [
  { name: "defaultBranch", type: "string", schema: { type: "string" }, description: "Branch tasks clone the repo at (and base agent branches / PRs on). Unset = the default from Settings → Git." },
  { name: "defaultGitMode", type: "string", schema: { type: "string", enum: [...GIT_MODES] }, description: "What happens to the work when a task completes: 'branch' (push a new agent branch), 'target' (push to defaultTargetBranch), 'main' (push to the base branch) or 'pr' (agent branch + pull request)." },
  { name: "defaultTargetBranch", type: "string", schema: { type: "string" }, description: "Branch to push to. Required when defaultGitMode is 'target', ignored otherwise." },
  { name: "defaultContext", type: "string", schema: { type: "string" }, description: "Instructions added to every task for this repo (the Context field)." },
  { name: "defaultPriority", type: "string", schema: { type: "string", enum: [...PRIORITY_LEVELS] }, description: "Queue priority: 'low', 'normal', 'high' or 'urgent'." },
  { name: "defaultEffort", type: "string", schema: { type: "string", enum: [...EFFORT_LEVELS, SMART_CHOICE] }, description: "Thinking effort: 'low', 'medium', 'high', 'xhigh', 'max', or 'smart' (picked per task by size)." },
  { name: "defaultCostBudget", type: "number", schema: { type: "number", exclusiveMinimum: 0 }, description: "Max spend in USD per task before the agent commits and stops." },
  { name: "defaultTokenBudget", type: "number", schema: { type: "number", exclusiveMinimum: 0 }, description: "Max total tokens per task before the agent commits and stops." },
  { name: "defaultAiProviderId", type: "string", schema: { type: "string" }, description: "AI provider connection id that runs this repo's tasks (see list_providers). Setting it turns defaultUseSmartProvider off." },
  { name: "defaultUseSmartProvider", type: "boolean", schema: { type: "boolean" }, description: "Let the smart picker choose the provider. Overrides defaultAiProviderId." },
  { name: "defaultModel", type: "string", schema: { type: "string" }, description: "Model id to pin for this repo's tasks, or 'smart' to pick one per task by size." },
  { name: "defaultLabels", type: "array", schema: { type: "array", items: { type: "string" } }, description: "Labels added to every task for this repo (stored lower-case, de-duplicated)." },
  { name: "defaultCreateValidationTask", type: "boolean", schema: { type: "boolean" }, description: "Queue a follow-up validation task when a task completes." },
  { name: "defaultAllowSubtasks", type: "boolean", schema: { type: "boolean" }, description: "Let agents create subtasks of their own." },
  { name: "defaultTeamId", type: "string", schema: { type: "string" }, description: "Team id (see list_teams) that runs this repo's tasks as a pipeline instead of a single agent. When adding a repo, omitting it uses the default team (if it suits the repo's workload); pass null to save the repo without a team." },
  { name: "defaultWorkload", type: "string", schema: { type: "string" }, description: "Workload plugin id for tasks that name none, e.g. 'design'. Unset = coding." },
  { name: "defaultConnectors", type: "array", schema: { type: "array", items: { type: "string", enum: [...CONNECTOR_TYPE_IDS] } }, description: "Connectors (connected accounts, Settings → Connectors) new tasks for this repo may use when they name none, e.g. ['gmail', 'notion']." },
  { name: "memoryEnabled", type: "boolean", schema: { type: "boolean" }, description: "Repo memory: learn short lessons from this repo's reviews and inject the relevant ones (within the global token budget) into its tasks. On by default; false switches it off (no extraction, nothing injected)." },
  { name: "suggestionsEnabled", type: "boolean", schema: { type: "boolean" }, description: "Suggested tasks: scan this repo on suggestionsSchedule with a read-only agent (no commits or pushes, the repo's provider and budget defaults) that proposes to-do tasks for the Suggested inbox. Off by default." },
  { name: "suggestionsSchedule", type: "string", schema: { type: "string" }, description: "Cron expression (minute hour day-of-month month day-of-week, worker time) for the suggested-task scan. Unset = weekly, Mondays at 06:00 (\"0 6 * * 1\")." },
  { name: "suggestionsMaxProposals", type: "number", schema: { type: "integer", minimum: 1, maximum: 20 }, description: "Most proposals one scan adds (1–20). Unset = 5." },
  { name: "maxConcurrentTasks", type: "number", schema: { type: "integer", minimum: 1 }, description: "Max tasks running against this repo at the same time. Unset = unlimited (only the global limit applies). Applies to already-queued tasks too." },
];

/** JSON Schema properties for the MCP tools: each field also accepts null (= clear it on update). */
export function repoSettingSchemaProperties(): Record<string, unknown> {
  return Object.fromEntries(
    REPO_SETTING_FIELDS.map((f) => [
      f.name,
      {
        ...f.schema,
        type: [f.schema.type, "null"],
        ...(Array.isArray(f.schema.enum) && { enum: [...f.schema.enum, null] }),
        description: f.description,
      },
    ]),
  );
}
