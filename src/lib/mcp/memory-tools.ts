// MCP tools for repo memory — the lessons learned from reviews and injected into later
// tasks on the same repo (src/lib/repo-memory.ts). They go through the same service layer
// (src/lib/repo-memory-store.ts) as the Repositories page and /api/v1/repos/memory.
import { McpToolError, type McpToolDefinition } from "./protocol";
import { MAX_LESSON_CHARS, MEMORY_CATEGORIES } from "@/lib/repo-memory";
import {
  addRepoMemory,
  deleteRepoMemory,
  listRepoMemory,
  updateRepoMemory,
  type MemoryServiceResult,
} from "@/lib/repo-memory-store";

type Tool = McpToolDefinition<unknown>;

function unwrap<T>(result: MemoryServiceResult<T>): T {
  if (!result.ok) {
    const hint = result.code === "repo_not_found" ? " Use list_repositories to see the saved ones." : result.code === "not_found" ? " Use list_repo_memory to see the lesson ids." : "";
    throw new McpToolError(`${result.message}${hint}`);
  }
  return result.value;
}

const URL_ARG = { type: "string", description: "The saved repo's clone URL (see list_repositories). SSH and HTTPS forms both match." };
const FIELD_PROPS = {
  text: { type: "string", description: `The lesson: one short imperative sentence (≤ ${MAX_LESSON_CHARS} chars) that applies to future tasks, e.g. "Run pnpm lint before committing."` },
  category: { type: "string", enum: [...MEMORY_CATEGORIES] },
  pinned: { type: "boolean", description: "Always injected (still counts toward the token budget), never auto-archived." },
  status: { type: "string", enum: ["active", "archived"], description: "Archived lessons are kept but never injected." },
  confidence: { type: "number", minimum: 0, maximum: 1 },
};

const listRepoMemoryTool: Tool = {
  name: "list_repo_memory",
  title: "List a repository's memory",
  access: "read",
  annotations: { readOnlyHint: true },
  description:
    "Lessons learned for a saved repository — short rules extracted in the background when a review requests changes, " +
    "when a task is approved after changes, or when a failed task is fixed, plus any written by hand. The most relevant " +
    "are added to each new task on the repo as a \"Repo lessons\" list within the global token budget (tokenBudget). " +
    "Returns the repo's memoryEnabled switch (change it with update_repository) and the lessons, pinned first.",
  inputSchema: {
    type: "object",
    properties: { url: URL_ARG, includeArchived: { type: "boolean", description: "Also list archived lessons. Default false." } },
    required: ["url"],
    additionalProperties: false,
  },
  async handler(args) {
    return unwrap(await listRepoMemory(args.url, args.includeArchived === true));
  },
};

const addRepoMemoryTool: Tool = {
  name: "add_repo_memory",
  title: "Add a lesson to a repository's memory",
  access: "write",
  annotations: { destructiveHint: false, idempotentHint: false },
  description: "Adds a lesson of your own to a saved repository's memory (source 'user'; an extraction never replaces it).",
  inputSchema: {
    type: "object",
    properties: { url: URL_ARG, ...FIELD_PROPS },
    required: ["url", "text"],
    additionalProperties: false,
  },
  async handler(args) {
    return { added: true, lesson: unwrap(await addRepoMemory(args)) };
  },
};

const updateRepoMemoryTool: Tool = {
  name: "update_repo_memory",
  title: "Update a lesson",
  access: "write",
  annotations: { destructiveHint: false, idempotentHint: true },
  description: "Edits, pins/unpins, archives or restores a lesson (by id, from list_repo_memory). Fields left out are unchanged.",
  inputSchema: {
    type: "object",
    properties: { id: { type: "string", description: "Lesson id." }, ...FIELD_PROPS },
    required: ["id"],
    additionalProperties: false,
  },
  async handler(args) {
    const { id, ...rest } = args as Record<string, unknown>;
    return { updated: true, lesson: unwrap(await updateRepoMemory(id, rest)) };
  },
};

const deleteRepoMemoryTool: Tool = {
  name: "delete_repo_memory",
  title: "Delete a lesson",
  access: "write",
  annotations: { destructiveHint: true, idempotentHint: true },
  description: "Deletes a lesson permanently. Prefer update_repo_memory with status 'archived' to keep it. Confirm with the user first.",
  inputSchema: { type: "object", properties: { id: { type: "string", description: "Lesson id." } }, required: ["id"], additionalProperties: false },
  async handler(args) {
    return { deleted: true, ...unwrap(await deleteRepoMemory(args.id)) };
  },
};

export const MEMORY_TOOLS: Tool[] = [listRepoMemoryTool, addRepoMemoryTool, updateRepoMemoryTool, deleteRepoMemoryTool];
