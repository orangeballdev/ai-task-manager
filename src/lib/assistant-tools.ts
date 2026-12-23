// The platform assistant's tools — I/O half of src/lib/assistant.ts.
//
// The tool list is the MCP server's (MCP_TOOLS in src/lib/mcp/tools.ts): every tool there
// except CHAT_EXCLUDED_TOOLS is offered with its own name, description and input schema,
// and runs through its own handler, so the assistant validates and writes exactly like
// MCP, the REST API and the UI (src/lib/task-actions.ts, src/lib/repo-service.ts). A tool
// added to the MCP server appears here with no code change. The additions are
// create_tasks, which expands into one create_task call per task (see expandCreateTasks()),
// and, in the user's own chats, the two tools for connected MCP servers (connected-servers.ts).
// Which calls wait for the user's approval is needsConfirmation() in src/lib/assistant.ts.
import type Anthropic from "@anthropic-ai/sdk";
import { MCP_TOOLS, type McpToolContext } from "./mcp/tools";
import { McpToolError, type McpToolDefinition } from "./mcp/protocol";
import { withEnabledWorkloads } from "./mcp/task-update";
import { listRecentRepositories, listRepositories } from "./repo-service";
import { resolveRepoDefaults } from "./repos";
import { normalizeOutputType } from "./output-type";
import { resolveTaskWorkload, startCreatesRun } from "./task-actions";
import {
  CREATE_TASKS_META,
  CREATE_TASKS_TOOL,
  MAX_BULK_TASKS,
  expandCreateTasks,
  isChatTool,
  needsConfirmation,
  summarizeAction,
  type ActionSummary,
} from "./assistant";
import { CONNECTED_TOOL_DEFINITIONS, isConnectedServerTool } from "./connected-servers";
import { executeConnectedCall, prepareConnectedCall } from "./connected-servers-runtime";

type McpTool = McpToolDefinition<McpToolContext>;

/** Who the assistant is acting for, and the request's settings. */
export interface AssistantToolContext {
  /** Signed-in account (null while sign-in is off): owns the tasks it creates. */
  userId: string | null;
  /** This deployment's origin, for links in tool results. */
  origin: string;
  /** Settings → Plugins, so a disabled workload isn't offered. */
  enabledPlugins: Record<string, boolean>;
  /**
   * May query the MCP servers in Settings → MCP Servers. Off unless set: only the user's own
   * chats set it (chatMayUseConnectedServers()), not Slack, webhooks or MCP send_chat_message,
   * where someone else may be writing or nobody is there to approve.
   */
  connectedServers?: boolean;
  /**
   * Optional policy for write calls, asked before a write runs or is queued for
   * confirmation (read tools are never asked). A string denies the call: the model gets it
   * back as the tool's error and nothing is done. `taskCount` is create_tasks' expanded task
   * count, 1 for start_task on a recurring template (it creates a run), 0 otherwise. Unset in the Chat page and Slack; webhook runs pass their
   * guardrails (WebhookRunGuard in src/lib/webhook-assistant.ts).
   */
  reviewWrite?: (call: { toolName: string; input: Record<string, unknown>; taskCount: number }) => string | null | Promise<string | null>;
}

const CONNECTED_SERVERS_OFF = "Connected servers can only be used from the user's own chats on the Chat page.";

function deniedResult(message: string): PreparedCall {
  return { kind: "result", result: { error: message, denied: true }, isError: true };
}

/** The MCP tool the chat may call by this name (undefined for unknown or excluded tools). */
function chatTool(name: string): McpTool | undefined {
  return isChatTool(name) ? MCP_TOOLS.find((t) => t.name === name) : undefined;
}

function mcpTool(name: string): McpTool {
  const tool = MCP_TOOLS.find((t) => t.name === name);
  if (!tool) throw new Error(`MCP tool '${name}' not found`);
  return tool;
}

/** The MCP tools the chat offers, in MCP_TOOLS order. */
export function chatMcpTools(): McpTool[] {
  return MCP_TOOLS.filter((t) => isChatTool(t.name));
}

function mcpContext(ctx: AssistantToolContext): McpToolContext {
  return {
    tokenId: "assistant",
    tokenName: "Assistant",
    origin: ctx.origin,
    enabledPlugins: ctx.enabledPlugins,
    createdByUserId: ctx.userId,
    via: "the assistant",
  };
}

/** The Anthropic tool definitions, in a fixed order (stable prompt-cache prefix). */
export function assistantToolDefinitions(enabledPlugins: Record<string, boolean>, opts: { connectedServers?: boolean } = {}): Anthropic.Tool[] {
  const tools = withEnabledWorkloads([...chatMcpTools(), mcpTool("create_task")], enabledPlugins);
  const createTask = tools.pop()!;

  const defs: Anthropic.Tool[] = tools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.inputSchema as Anthropic.Tool.InputSchema,
  }));

  if (opts.connectedServers) defs.push(...CONNECTED_TOOL_DEFINITIONS);

  const taskSchema = { ...createTask.inputSchema, description: "One task — the same fields as the MCP create_task tool." };
  defs.push({
    name: CREATE_TASKS_TOOL,
    description:
      "Create one or more tasks. Either pass 'tasks' (a list of individual tasks), or a 'template' plus " +
      "'repositories' to create one task per repository: \"all\" for every saved repository, or a list of " +
      "repository URLs or names (see list_repositories) — saved ones, or recently used unsaved ones from its " +
      "recentRepositories (those have no saved defaults; \"all\" never includes them). In a template, {repo} becomes each repository's name and " +
      "{repoUrl} its URL. Each task is validated and created exactly like create_task: saved-repository defaults fill " +
      "every field you leave out, and tasks start disabled in the backlog unless autoStart is true. Creating more than " +
      "one task waits for the user's confirmation (the result says awaiting_confirmation). " +
      `At most ${MAX_BULK_TASKS} tasks per call.\n\n` +
      `create_task reference:\n${createTask.description}`,
    input_schema: {
      type: "object",
      properties: {
        template: { ...taskSchema, description: "A task to create once, or once per repository with 'repositories'. Leave out 'repos' when fanning out." },
        repositories: {
          anyOf: [
            { type: "string", enum: ["all"] },
            { type: "array", items: { type: "string" }, minItems: 1, maxItems: MAX_BULK_TASKS },
          ],
          description: "With 'template': \"all\" (every saved repository) or repository URLs / names — saved or recently used (list_repositories' recentRepositories).",
        },
        tasks: { type: "array", items: taskSchema, minItems: 1, maxItems: MAX_BULK_TASKS, description: "Explicit list of tasks to create." },
      },
      additionalProperties: false,
    },
  });
  // Cache the tool list (it's identical on every request).
  defs[defs.length - 1] = { ...defs[defs.length - 1], cache_control: { type: "ephemeral" } };
  return defs;
}

/** What to do with one tool call. */
export type PreparedCall =
  | { kind: "result"; result: unknown; isError: boolean }
  | { kind: "confirm"; toolName: string; input: Record<string, unknown>; summary: ActionSummary };

function errorResult(err: unknown): { kind: "result"; result: unknown; isError: true } {
  const message = err instanceof McpToolError || err instanceof Error ? err.message : String(err);
  return { kind: "result", result: { error: message }, isError: true };
}

/**
 * Checks each expanded task the way createTaskFromInput() will — the workload against the
 * repos' saved defaults, output type and plugin fields — so a request that can't succeed
 * fails before the user is asked to approve it. Creation re-validates everything.
 */
async function preflightTasks(tasks: Record<string, unknown>[]): Promise<string[]> {
  const problems: string[] = [];
  for (const [i, t] of tasks.entries()) {
    const repos = Array.isArray(t.repos) ? t.repos : [];
    const urls = repos
      .map((r) => (typeof r === "string" ? r : r && typeof r === "object" ? (r as { url?: unknown }).url : undefined))
      .filter((u): u is string => typeof u === "string" && !!u.trim());
    if (t.reviewOnly === true) continue;
    const defaults = await resolveRepoDefaults(urls);
    const outputType = typeof t.outputType === "string" && t.outputType ? normalizeOutputType(t.outputType) : undefined;
    const check = await resolveTaskWorkload({
      workload: t.workload,
      outputType,
      workloadOptions: t.workloadOptions,
      storageInputs: t.storageInputs,
      storageOutput: t.storageOutput,
      repoCount: urls.length,
      repoDefaultWorkload: defaults.defaultWorkload,
      teamId: typeof t.teamId === "string" && t.teamId ? t.teamId : null,
    });
    if (!check.ok) problems.push(`Task ${i + 1}${typeof t.title === "string" ? ` (${t.title})` : ""}: ${check.message}`);
  }
  return problems;
}

/**
 * Handles one tool call from the model: read tools run now; a write runs now unless
 * needsConfirmation() says it waits for the user (bulk, destructive or shared settings), in
 * which case it's returned as a pending action for the caller to store and show the user.
 * `signal` (the turn's Stop) ends the wait for a connected server.
 */
export async function prepareToolCall(name: string, rawInput: unknown, ctx: AssistantToolContext, signal?: AbortSignal): Promise<PreparedCall> {
  const input = rawInput && typeof rawInput === "object" && !Array.isArray(rawInput) ? (rawInput as Record<string, unknown>) : {};
  try {
    if (name === CREATE_TASKS_TOOL) {
      const saved = await listRepositories();
      // Names can also match recently used repos that were never saved ("all" stays saved-only).
      const recent = input.repositories !== undefined ? await listRecentRepositories({ savedUrls: saved.map((r) => r.url) }) : [];
      const expansion = expandCreateTasks(input, saved, recent);
      if (!expansion.ok) return { kind: "result", result: { error: expansion.message }, isError: true };
      const problems = await preflightTasks(expansion.tasks);
      if (problems.length) {
        return { kind: "result", result: { error: "Nothing was created — fix these and call create_tasks again.", problems }, isError: true };
      }
      const normalized = { tasks: expansion.tasks };
      const denied = await ctx.reviewWrite?.({ toolName: name, input: normalized, taskCount: expansion.tasks.length });
      if (denied) return deniedResult(denied);
      if (needsConfirmation(CREATE_TASKS_META, input, expansion.tasks.length)) {
        return { kind: "confirm", toolName: name, input: normalized, summary: summarizeAction(name, input, expansion.tasks) };
      }
      const result = await executeAction(name, normalized, ctx);
      return { kind: "result", result, isError: !isSuccess(result) };
    }
    if (isConnectedServerTool(name)) {
      if (!ctx.connectedServers) return { kind: "result", result: { error: CONNECTED_SERVERS_OFF }, isError: true };
      return await prepareConnectedCall(name, input, ctx, signal);
    }
    const tool = chatTool(name);
    if (tool) {
      if (tool.access !== "read") {
        // start_task on a recurring template creates a run, so it counts as one new task.
        const taskCount = name === "start_task" && (await startCreatesRun(input.id)) ? 1 : 0;
        const denied = await ctx.reviewWrite?.({ toolName: name, input, taskCount });
        if (denied) return deniedResult(denied);
      }
      if (needsConfirmation(tool, input)) {
        return { kind: "confirm", toolName: name, input, summary: summarizeAction(name, input, undefined, tool) };
      }
      return { kind: "result", result: await tool.handler(input, mcpContext(ctx)), isError: false };
    }
    return { kind: "result", result: { error: `Unknown tool '${name}'.` }, isError: true };
  } catch (err) {
    return errorResult(err);
  }
}

export interface BulkCreateResult {
  created: number;
  failed: number;
  results: ({ index: number; ok: true; task: unknown } | { index: number; ok: false; error: string })[];
}

/** Whether an executed action did anything (a bulk create with at least one task created). */
export function isSuccess(result: unknown): boolean {
  if (!result || typeof result !== "object") return true;
  const r = result as Partial<BulkCreateResult> & { error?: unknown };
  if (r.error !== undefined) return false;
  if (typeof r.created === "number") return r.created > 0;
  return true;
}

/**
 * Executes a write — right away, or once the user approved it. create_tasks runs MCP
 * create_task once per task and reports each one, so one bad task doesn't hide the rest.
 * Errors from a single write throw (McpToolError carries the service's message).
 */
export async function executeAction(toolName: string, input: Record<string, unknown>, ctx: AssistantToolContext): Promise<unknown> {
  if (toolName === CREATE_TASKS_TOOL) {
    const tasks = Array.isArray(input.tasks) ? (input.tasks as Record<string, unknown>[]) : [];
    const create = mcpTool("create_task");
    const results: BulkCreateResult["results"] = [];
    for (const [index, args] of tasks.entries()) {
      try {
        const out = (await create.handler(args, mcpContext(ctx))) as { task?: unknown };
        results.push({ index, ok: true, task: out.task });
      } catch (err) {
        results.push({ index, ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    }
    const created = results.filter((r) => r.ok).length;
    return { created, failed: results.length - created, results } satisfies BulkCreateResult;
  }
  if (isConnectedServerTool(toolName)) {
    if (!ctx.connectedServers) throw new McpToolError(CONNECTED_SERVERS_OFF);
    return executeConnectedCall(toolName, input, ctx);
  }
  const tool = chatTool(toolName);
  if (!tool) throw new McpToolError(`Unknown action '${toolName}'.`);
  return tool.handler(input, mcpContext(ctx));
}

/** The write tools the assistant can call (create_tasks included) — what a webhook's allowlist may name. */
export function assistantWriteToolNames(): string[] {
  return [CREATE_TASKS_TOOL, ...chatMcpTools().filter((t) => t.access !== "read").map((t) => t.name)];
}
