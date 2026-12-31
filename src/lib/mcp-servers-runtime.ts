/**
 * Worker-side half of external MCP servers (see src/lib/mcp-servers.ts).
 *
 * `prepareMcpServers()` loads the enabled servers from Settings → MCP Servers and
 * turns them into what the task's provider needs:
 *   - Claude CLI: a `--mcp-config` JSON file in a private (0700) per-run temp dir,
 *     so the run's tokens never land in the workspace or a repo,
 *   - Codex CLI: `--config mcp_servers.<name>.…` overrides,
 * plus a prompt section and a log summary. API-based providers run their own tool
 * loop and can't use MCP servers, so they get nothing (and a log line saying so).
 *
 * What the agent is given is a relay, not the server: see src/lib/mcp-relay-runtime.ts.
 *
 * A run of an agent's task (the task, or one of its parents, has `agentId`) also gets the
 * servers attached to that agent (`Agent.mcpServers`, the MCP tools' `connectors`), even
 * while one is switched off for everyone else.
 *
 * OAuth servers get a fresh `Authorization: Bearer` header (refreshed when it
 * would expire within MCP_OAUTH_RUN_REFRESH_MARGIN_MS). One that isn't signed in,
 * or whose refresh fails, is left out and the summary says why.
 */
import fs from "fs/promises";
import os from "os";
import path from "path";
import { prisma } from "@/lib/db";
import {
  buildClaudeMcpConfig,
  buildCodexMcpArgs,
  buildMcpServersPrompt,
  providerSupportsMcp,
  type AgentMcpConfig,
  type McpServerConfig,
} from "@/lib/mcp-servers";
import { MCP_OAUTH_RUN_REFRESH_MARGIN_MS } from "@/lib/mcp-server-oauth";
import { configWithAuth } from "@/lib/mcp-server-oauth-runtime";
import { withRunTokens } from "@/lib/mcp/run-tokens";
import { relayMcpServers, type RelayOptions } from "@/lib/mcp-relay-runtime";
import { parseStoredStringList } from "@/lib/agents";

export interface PreparedMcpServers {
  mcp: AgentMcpConfig | undefined;
  promptSection: string;
  /** The servers actually attached. */
  serverNames: string[];
  /** Single line for the task log, or "" when there's nothing to say. */
  summary: string;
  cleanup: () => Promise<void>;
}

const NOOP = async () => {};

/** Enabled servers, plus `alsoIds` (an agent's attached servers) whether enabled or not. */
function serversWhere(alsoIds: string[]) {
  return alsoIds.length > 0 ? { OR: [{ enabled: true }, { id: { in: alsoIds } }] } : { enabled: true };
}

/**
 * Ids of the MCP servers attached to the agents that own this task: its own agent and those of
 * its parent tasks (a subtask of an agent's task is still the agent's run). [] for other tasks.
 */
export async function agentMcpServerIdsForTask(taskId: string): Promise<string[]> {
  const agentIds = new Set<string>();
  const seen = new Set<string>();
  let cursor: string | null = taskId;
  for (let depth = 0; cursor && depth < 20 && !seen.has(cursor); depth++) {
    seen.add(cursor);
    const t: { agentId: string | null; parentTaskId: string | null } | null =
      await prisma.task.findUnique({ where: { id: cursor }, select: { agentId: true, parentTaskId: true } });
    if (!t) break;
    if (t.agentId) agentIds.add(t.agentId);
    cursor = t.parentTaskId;
  }
  if (agentIds.size === 0) return [];
  const agents: { mcpServers: string | null }[] = await prisma.agent.findMany({ where: { id: { in: [...agentIds] } }, select: { mcpServers: true } });
  return [...new Set(agents.flatMap((a) => parseStoredStringList(a.mcpServers)))];
}

/**
 * The enabled servers, ready to hand to an agent (OAuth tokens included).
 * Servers whose OAuth sign-in is missing or can't be refreshed are returned in
 * `unavailable` instead.
 */
export async function loadEnabledMcpServers(alsoIds: string[] = []): Promise<{ servers: McpServerConfig[]; unavailable: { name: string; reason: string }[] }> {
  const rows = await prisma.mcpServer.findMany({ where: serversWhere(alsoIds), orderBy: { name: "asc" } });
  const servers: McpServerConfig[] = [];
  const unavailable: { name: string; reason: string }[] = [];
  for (const row of rows) {
    try {
      servers.push(await configWithAuth(row, MCP_OAUTH_RUN_REFRESH_MARGIN_MS));
    } catch (err) {
      unavailable.push({ name: row.name, reason: err instanceof Error ? err.message : String(err) });
    }
  }
  return { servers, unavailable };
}

/** How a run's calls to external servers are controlled. */
export interface RunMcpOptions {
  /** Decides each tool call (mcpToolGate()). Without one, only read-only tools work. */
  gate?: RelayOptions["gate"];
  audit?: RelayOptions["audit"];
  /** Working directory and environment for local (stdio) servers. */
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

const READ_ONLY_GATE: RelayOptions["gate"] = async (call) => call.readOnly
  ? { allowed: true }
  : { allowed: false, message: "Only read-only tools are available here." };

/**
 * `extraServers` are servers the worker itself provides for this run (the connectors
 * server, src/lib/connectors/mcp-host-runtime.ts). They're attached alongside the
 * user's servers but listed in the prompt by their own section, not this one.
 */
export async function prepareMcpServers(taskId: string, providerType: string, extraServers: McpServerConfig[] = [], excludeNames: string[] = [], run: RunMcpOptions = {}): Promise<PreparedMcpServers> {
  const empty = { mcp: undefined, promptSection: "", serverNames: [], summary: "", cleanup: NOOP };
  const agentServerIds = await agentMcpServerIdsForTask(taskId).catch(() => [] as string[]);
  if (!providerSupportsMcp(providerType)) {
    const names = (await prisma.mcpServer.findMany({ where: serversWhere(agentServerIds), orderBy: { name: "asc" }, select: { name: true } }))
      .map((r: { name: string }) => r.name);
    if (names.length === 0) return empty;
    return {
      ...empty,
      summary: `MCP servers not attached: the ${providerType} provider doesn't support MCP (only the Claude CLI and Codex CLI do). Configured: ${names.join(", ")}`,
    };
  }

  const loaded = await loadEnabledMcpServers(agentServerIds);
  // A user server that happens to use the same name as one of ours is left out.
  const extraNames = new Set(extraServers.map((s) => s.name));
  // Servers whose credentials the user refused this task (approval rules, use_secret).
  const excluded = new Set(excludeNames);
  const allowedUserServers = loaded.servers.filter((s) => !extraNames.has(s.name) && !excluded.has(s.name));
  // This app's own tokens are swapped for per-run tokens tied to this task, so /api/mcp knows
  // which run is calling (agent self-modification guard) — src/lib/mcp/run-tokens.ts.
  const runTokens = await withRunTokens(taskId, allowedUserServers);
  // The agent gets a localhost relay per server instead of the server's address and credentials;
  // the relay checks every tool call (src/lib/mcp-relay-runtime.ts).
  const gate = run.gate ?? READ_ONLY_GATE;
  const own = new Set(runTokens.own);
  let relayed: Awaited<ReturnType<typeof relayMcpServers>>;
  try {
    relayed = await relayMcpServers(taskId, runTokens.servers, { gate: (call) => gate({ ...call, ownServer: own.has(call.server) }), audit: run.audit, cwd: run.cwd, env: run.env });
  } catch (err) {
    await runTokens.cleanup();
    throw err;
  }
  const userServers = relayed.servers;
  const release = async () => {
    await relayed.cleanup();
    await runTokens.cleanup();
  };
  const unavailable = [
    ...loaded.unavailable,
    ...loaded.servers.filter((s) => excluded.has(s.name)).map((s) => ({ name: s.name, reason: "its credentials weren't approved for this task" })),
    ...loaded.servers.filter((s) => extraNames.has(s.name)).map((s) => ({ name: s.name, reason: "name is reserved for a built-in server" })),
  ];
  const unavailableNote = unavailable.length > 0
    ? `not attached: ${unavailable.map((u) => `${u.name} (${u.reason})`).join("; ")}`
    : "";
  const servers = [...userServers, ...extraServers];
  if (servers.length === 0) {
    await release();
    return { ...empty, summary: unavailableNote };
  }
  const names = userServers.map((s) => s.name).join(", ");

  if (providerType === "codex-cli") {
    const { args, skipped } = buildCodexMcpArgs(servers);
    const used = servers.filter((s) => !skipped.includes(s.name));
    const usedUser = used.filter((s) => !extraNames.has(s.name));
    return {
      mcp: args.length > 0 ? { codexArgs: args } : undefined,
      promptSection: buildMcpServersPrompt(usedUser),
      serverNames: used.map((s) => s.name),
      summary: [
        usedUser.length > 0 ? `MCP servers: ${usedUser.map((s) => s.name).join(", ")}` : "",
        skipped.length > 0 ? `skipped (Codex doesn't support SSE servers): ${skipped.join(", ")}` : "",
        unavailableNote,
      ].filter(Boolean).join(" | "),
      cleanup: release,
    };
  }

  const root = await fs.mkdtemp(path.join(os.tmpdir(), `ctm-mcp-${taskId.slice(0, 12)}-`));
  const file = path.join(root, "mcp.json");
  await fs.writeFile(file, JSON.stringify(buildClaudeMcpConfig(servers), null, 2), { mode: 0o600 });
  return {
    mcp: { claudeConfigPath: file },
    promptSection: buildMcpServersPrompt(userServers),
    serverNames: servers.map((s) => s.name),
    summary: [names ? `MCP servers: ${names}` : "", unavailableNote].filter(Boolean).join(" | "),
    cleanup: async () => {
      await fs.rm(root, { recursive: true, force: true }).catch(() => {});
      await release();
    },
  };
}
