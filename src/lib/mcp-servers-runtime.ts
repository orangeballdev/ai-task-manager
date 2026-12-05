/**
 * Worker-side half of external MCP servers (see src/lib/mcp-servers.ts).
 *
 * `prepareMcpServers()` loads the enabled servers from Settings → MCP Servers and
 * turns them into what the task's provider needs:
 *   - Claude CLI: a `--mcp-config` JSON file in a private (0700) per-run temp dir,
 *     so the env/header secrets never land in the workspace or a repo,
 *   - Codex CLI: `--config mcp_servers.<name>.…` overrides,
 * plus a prompt section and a log summary. API-based providers run their own tool
 * loop and can't use MCP servers, so they get nothing (and a log line saying so).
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

/**
 * The enabled servers, ready to hand to an agent (OAuth tokens included).
 * Servers whose OAuth sign-in is missing or can't be refreshed are returned in
 * `unavailable` instead.
 */
export async function loadEnabledMcpServers(): Promise<{ servers: McpServerConfig[]; unavailable: { name: string; reason: string }[] }> {
  const rows = await prisma.mcpServer.findMany({ where: { enabled: true }, orderBy: { name: "asc" } });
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

export async function prepareMcpServers(taskId: string, providerType: string): Promise<PreparedMcpServers> {
  const empty = { mcp: undefined, promptSection: "", serverNames: [], summary: "", cleanup: NOOP };
  if (!providerSupportsMcp(providerType)) {
    const names = (await prisma.mcpServer.findMany({ where: { enabled: true }, orderBy: { name: "asc" }, select: { name: true } }))
      .map((r: { name: string }) => r.name);
    if (names.length === 0) return empty;
    return {
      ...empty,
      summary: `MCP servers not attached — the ${providerType} provider doesn't support MCP (only the Claude CLI and Codex CLI do). Configured: ${names.join(", ")}`,
    };
  }

  const { servers, unavailable } = await loadEnabledMcpServers();
  const unavailableNote = unavailable.length > 0
    ? `not attached (OAuth): ${unavailable.map((u) => `${u.name} — ${u.reason}`).join("; ")}`
    : "";
  if (servers.length === 0) return { ...empty, summary: unavailableNote };
  const names = servers.map((s) => s.name).join(", ");

  if (providerType === "codex-cli") {
    const { args, skipped } = buildCodexMcpArgs(servers);
    const used = servers.filter((s) => !skipped.includes(s.name));
    return {
      mcp: args.length > 0 ? { codexArgs: args } : undefined,
      promptSection: buildMcpServersPrompt(used),
      serverNames: used.map((s) => s.name),
      summary: [
        used.length > 0 ? `MCP servers: ${used.map((s) => s.name).join(", ")}` : "",
        skipped.length > 0 ? `skipped (Codex doesn't support SSE servers): ${skipped.join(", ")}` : "",
        unavailableNote,
      ].filter(Boolean).join(" | "),
      cleanup: NOOP,
    };
  }

  const root = await fs.mkdtemp(path.join(os.tmpdir(), `ctm-mcp-${taskId.slice(0, 12)}-`));
  const file = path.join(root, "mcp.json");
  await fs.writeFile(file, JSON.stringify(buildClaudeMcpConfig(servers), null, 2), { mode: 0o600 });
  return {
    mcp: { claudeConfigPath: file },
    promptSection: buildMcpServersPrompt(servers),
    serverNames: servers.map((s) => s.name),
    summary: [`MCP servers: ${names}`, unavailableNote].filter(Boolean).join(" | "),
    cleanup: async () => {
      await fs.rm(root, { recursive: true, force: true }).catch(() => {});
    },
  };
}
