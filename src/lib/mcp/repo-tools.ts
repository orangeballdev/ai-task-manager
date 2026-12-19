// MCP tools for the saved repositories (the Repositories page): list them (plus recently
// used unsaved repos, see src/lib/recent-repos.ts), and add, update or remove one. They go through src/lib/repo-service.ts — the same functions
// behind /api/repos (UI) and /api/v1/repos — so validation, SSH/HTTPS duplicate
// detection and the "omitted = unchanged, null = clear" update rule match exactly.
import { McpToolError, type McpToolDefinition } from "./protocol";
import { repoSettingSchemaProperties } from "@/lib/repo-fields";
import { RECENT_REPO_DAYS, RECENT_REPO_LIMIT } from "@/lib/recent-repos";
import {
  addRepository,
  listRecentRepositories,
  listRepositories,
  removeRepository,
  updateRepository,
  type PublicSavedRepo,
  type RepoServiceResult,
} from "@/lib/repo-service";

// Generic over the context so tools.ts can register them with its McpToolContext.
type Tool = McpToolDefinition<unknown>;

const HINTS: Partial<Record<string, string>> = {
  repo_exists: "Use update_repository to change a saved repository.",
  repo_not_found: "Use list_repositories to see the saved ones, or add_repository to save it.",
};

function unwrap(result: RepoServiceResult<PublicSavedRepo>): PublicSavedRepo {
  if (!result.ok) {
    const hint = HINTS[result.code];
    throw new McpToolError(hint ? `${result.message} ${hint}` : result.message);
  }
  return result.value;
}

const URL_ARG = {
  type: "string",
  description: "The saved repo's clone URL (see list_repositories). Its SSH and HTTPS forms both match.",
};

const listRepositoriesTool: Tool = {
  name: "list_repositories",
  title: "List repositories",
  access: "read",
  annotations: { readOnlyHint: true },
  description:
    "Repositories saved on the Repositories page (`repositories`), with their per-repo task defaults (branch, " +
    "after-completion mode, priority, labels, team, …) and concurrency cap. Every setting is present, null when " +
    "unset, so you can change one and pass it to update_repository. Also lists `recentRepositories`: repos used by " +
    `tasks in the last ${RECENT_REPO_DAYS} days that were never saved (saved: false; the ${RECENT_REPO_LIMIT} most ` +
    "recently used, newest first, with lastUsedAt, lastBranch — the branch the newest task used, null for the " +
    "default — and recentTaskCount). Unsaved repos have no per-repo defaults: tasks on them get only what you pass " +
    "(and update_repository doesn't apply until they're saved with add_repository). Use the URL from either list " +
    "when creating a task. Pass includeRecent: false to list only saved repositories.",
  inputSchema: {
    type: "object",
    properties: {
      includeRecent: {
        type: "boolean",
        description: "Include recentRepositories (recently used, unsaved). Default true.",
      },
    },
    additionalProperties: false,
  },
  async handler(args) {
    const repositories = await listRepositories();
    if (args.includeRecent === false) return { repositories };
    const recentRepositories = await listRecentRepositories({ savedUrls: repositories.map((r) => r.url) });
    return { repositories, recentRepositories };
  },
};

const addRepositoryTool: Tool = {
  name: "add_repository",
  title: "Save a repository",
  access: "write",
  annotations: { destructiveHint: false, idempotentHint: false },
  description:
    "Saves a Git repository on the Repositories page so tasks can use it, optionally with task defaults that tasks " +
    "created against it inherit (a value set on the task itself always wins). The alias defaults to the repo name " +
    "from the URL. Fails if the repo is already saved — also as the same repo in SSH vs HTTPS form; use " +
    "update_repository to change one.",
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string", description: "Clone URL, HTTPS or SSH, e.g. https://github.com/acme/api.git." },
      alias: { type: "string", description: "Short name, also the folder it's cloned into. Defaults to the repo name from the URL." },
      ...repoSettingSchemaProperties(),
    },
    required: ["url"],
    additionalProperties: false,
  },
  async handler(args) {
    return { added: true, repository: unwrap(await addRepository(args)) };
  },
};

const updateRepositoryTool: Tool = {
  name: "update_repository",
  title: "Update a saved repository",
  access: "write",
  annotations: { destructiveHint: false, idempotentHint: true },
  description:
    "Changes a saved repository's alias, clone URL (newUrl) and/or task defaults and concurrency cap. Fields left " +
    "out are unchanged; null clears one (back to the system default). Fails if no saved repo matches url, or if " +
    "newUrl is already another saved repo.",
  inputSchema: {
    type: "object",
    properties: {
      url: URL_ARG,
      newUrl: { type: "string", description: "New clone URL, e.g. after the repo moved or to fix a typo." },
      alias: { type: ["string", "null"], description: "New alias. null or an empty string re-derives it from the URL." },
      ...repoSettingSchemaProperties(),
    },
    required: ["url"],
    additionalProperties: false,
  },
  async handler(args) {
    return { updated: true, repository: unwrap(await updateRepository(args)) };
  },
};

const removeRepositoryTool: Tool = {
  name: "remove_repository",
  title: "Remove a saved repository",
  access: "write",
  annotations: { destructiveHint: true, idempotentHint: true },
  description:
    "Removes a repository from the saved list, with its task defaults. Tasks and task history that used it are " +
    "not touched, and it can be saved again with add_repository. Confirm with the user first.",
  inputSchema: { type: "object", properties: { url: URL_ARG }, required: ["url"], additionalProperties: false },
  async handler(args) {
    return { removed: true, repository: unwrap(await removeRepository(args)) };
  },
};

export const REPO_TOOLS: Tool[] = [listRepositoriesTool, addRepositoryTool, updateRepositoryTool, removeRepositoryTool];
