// The assistant chat's calls to the MCP servers in Settings → MCP Servers: the I/O half of
// connected-servers.ts. It uses what task runs use: configWithAuth() for the sign-in,
// createUpstream() / listAllTools() for the connection, isReadOnlyTool() for what counts as
// reading, and the approval rules.
//
// Every lookup and call reads the server's row again, so a change in Settings (switched off,
// signed in, new address) applies at once. Nothing here throws for a server's fault: the
// assistant gets a short, redacted error it can explain.
import { prisma } from "./db";
import type { McpServer } from "@/generated/prisma/client";
import type { PreparedCall } from "./assistant-tools";
import { evaluateRules, type ApprovalRuleLike } from "./approval-rules";
import { loadRulesForTask } from "./approval-rules-store";
import { appBaseUrl } from "./slack-assistant";
import { DEFAULT_APP_HOST } from "./app-host";
import { isReadOnlyTool, listAllTools, type RelayTool, type RelayUpstream } from "./mcp-relay";
import { createUpstream } from "./mcp-relay-runtime";
import { McpRpcError, toTestError } from "./mcp-server-check";
import { mcpServerCarriesCredentials, McpTestError, rowAuthType, rowToConfig, type McpServerConfig } from "./mcp-servers";
import { configWithAuth } from "./mcp-server-oauth-runtime";
import { MCP_SERVER_NAME } from "./mcp/protocol";
import { hashMcpToken } from "./mcp/tokens";
import { CALL_CONNECTED_TOOL, LIST_CONNECTED_TOOLS } from "./external-call-view";
import {
  callOutcome,
  callSummary,
  connectedError,
  isOwnMcpUrl,
  lookupSummary,
  mapStrings,
  OUTSIDE_DATA_NOTE,
  serverFingerprint,
  serverOverview,
  serverRedactor,
  tokensInConfig,
  toolListing,
} from "./connected-servers";

/** How long the chat waits for a server: to connect, to list its tools, to answer a call. */
export const CONNECTED_TIMEOUTS = { connectMs: 20_000, listMs: 20_000, callMs: 60_000 };
/** Largest answer read from a server at all. */
const MAX_RESPONSE_BYTES = 5_000_000;

const OWN_SERVER = "This is this app itself. Its tools are already yours directly, so use those.";

export interface ConnectedServersContext {
  /** This deployment's origin, to recognise the app's own server in the list. */
  origin: string;
}

type Input = Record<string, unknown>;

const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const failed = (result: Record<string, unknown>): PreparedCall => ({ kind: "result", result, isError: true });

// ---------------------------------------------------------------------------
// Which servers
// ---------------------------------------------------------------------------

async function ownOrigins(ctx: ConnectedServersContext): Promise<string[]> {
  const row = await prisma.setting.findUnique({ where: { key: "app_host" } }).catch(() => null);
  return [ctx.origin, appBaseUrl(row?.value || DEFAULT_APP_HOST)].filter(Boolean);
}

/** Whether a server is this app's own MCP server, by its address or by one of our tokens in its settings. */
async function isOwnServer(row: McpServer, cfg: McpServerConfig, ctx: ConnectedServersContext): Promise<boolean> {
  if (isOwnMcpUrl(row.url, await ownOrigins(ctx))) return true;
  const hashes = [...tokensInConfig(cfg), ...(row.oauthAccessToken ? [row.oauthAccessToken] : [])].map(hashMcpToken);
  return hashes.length > 0 && (await prisma.mcpToken.count({ where: { keyHash: { in: hashes } } })) > 0;
}

/** The enabled server with exactly this name, or the error to hand back. */
async function findServer(name: string, ctx: ConnectedServersContext): Promise<{ row: McpServer } | { error: Record<string, unknown> }> {
  if (!name) return { error: { error: "Name the server: list_connected_tools without arguments shows the connected ones." } };
  const row = await prisma.mcpServer.findUnique({ where: { name } });
  if (!row) return { error: { error: `No connected server is called '${name}'. list_connected_tools without arguments shows the connected ones.` } };
  if (!row.enabled) return { error: connectedError(name, "this server is switched off. The user can switch it on in Settings → MCP Servers.") };
  if (await isOwnServer(row, rowToConfig(row), ctx)) return { error: connectedError(name, OWN_SERVER) };
  return { row };
}

// ---------------------------------------------------------------------------
// Approval rules
// ---------------------------------------------------------------------------

async function loadRules(): Promise<ApprovalRuleLike[]> {
  try {
    return await loadRulesForTask({ agentId: null });
  } catch {
    throw new Error("The approval rules couldn't be checked, so the server wasn't contacted. Try again in a moment.");
  }
}

/** Why even connecting needs the user's approval (a rule on this server's stored credentials), or null. */
function credentialRule(rules: ApprovalRuleLike[], row: McpServer): string | null {
  if (!mcpServerCarriesCredentials(row)) return null;
  const e = evaluateRules(rules, { agentId: null }, { action: "use_secret", secret: `mcp:${row.name}` });
  return e.required ? e.reason : null;
}

// ---------------------------------------------------------------------------
// Connecting
// ---------------------------------------------------------------------------

class Interrupted extends Error {}

/** `work`, or an error once `ms` passed or the user pressed Stop. */
async function within<T>(work: Promise<T>, ms: number, message: string, signal?: AbortSignal): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  work.catch(() => {}); // it may still fail after we stopped waiting
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Interrupted(message)), ms);
        onAbort = () => reject(new Interrupted("stopped by the user."));
        if (signal?.aborted) onAbort();
        else signal?.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

const seconds = (ms: number) => `${Math.max(1, Math.round(ms / 1000))} seconds`;

interface Connection {
  up: RelayUpstream;
  tools: Map<string, RelayTool>;
  redact: (s: string) => string;
}

function failureMessage(err: unknown, row: McpServer): string {
  const e = toTestError(err);
  if (e.status !== "auth_required") return err instanceof Interrupted ? err.message : e.message;
  return rowAuthType(row) === "oauth"
    ? "the server didn't accept the sign-in. Sign in again on Settings → MCP Servers."
    : `the server refused the connection's credentials. Check them on Settings → MCP Servers. ${e.message}`;
}

/**
 * Connects, reads the tool list and runs `work`, then closes. Whatever goes wrong becomes a
 * redacted error result. `tool` only labels it.
 */
async function withServer(
  row: McpServer,
  opts: { signal?: AbortSignal; tool?: string },
  work: (c: Connection) => Promise<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  const t = CONNECTED_TIMEOUTS;
  let redact = redactorFor(row, rowToConfig(row));
  let upstream: ReturnType<typeof createUpstream> | null = null;
  try {
    // The sign-in check has a clear message of its own ("Sign in on Settings → MCP Servers").
    const cfg = await within(configWithAuth(row).catch((e: unknown) => {
      throw new McpTestError(e instanceof Error ? e.message : String(e));
    }), t.connectMs, "renewing the sign-in took too long. Try again, or sign in again on Settings → MCP Servers.", opts.signal);
    redact = redactorFor(row, cfg);
    upstream = createUpstream(cfg, { connectTimeoutMs: t.connectMs, maxResponseBytes: MAX_RESPONSE_BYTES });
    const slow = `it didn't answer within ${seconds(t.connectMs)}. It may be offline: check it with "Test connection" on Settings → MCP Servers.`;
    const up = await within(upstream.get(), t.connectMs, slow, opts.signal);
    // A copy of this app reached some other way (a wrapper command, another address).
    if ((up.init.serverInfo as { name?: unknown } | undefined)?.name === MCP_SERVER_NAME) return connectedError(row.name, OWN_SERVER, opts.tool);
    const tools = await within(listAllTools(up), t.listMs, `it connected but didn't list its tools within ${seconds(t.listMs)}.`, opts.signal);
    return await work({ up, tools, redact });
  } catch (err) {
    return connectedError(row.name, redact(failureMessage(err, row)), opts.tool);
  } finally {
    // Not awaited: ending a session can take a few seconds and the answer is already here.
    void upstream?.close().catch(() => {});
  }
}

function redactorFor(row: McpServer, cfg: McpServerConfig): (s: string) => string {
  const r = serverRedactor(row, cfg, cfg.transport === "stdio" ? process.env : {});
  return (s) => r.redact(s);
}

const noSuchTool = (server: string, tool: string) =>
  connectedError(server, `it has no tool called '${tool}'. list_connected_tools with this server shows the exact names.`, tool);

/** Sends one call. A failure that leaves it open whether a change happened says so. */
async function sendCall(c: Connection, row: McpServer, tool: RelayTool, args: Input, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const ms = CONNECTED_TIMEOUTS.callMs;
  try {
    const result = await within(c.up.request("tools/call", { name: tool.name, arguments: args }), ms, `it didn't answer within ${seconds(ms)}.`, signal);
    return callOutcome(row.name, tool.name, result, c.redact);
  } catch (err) {
    const unsure = !(err instanceof McpRpcError) && !isReadOnlyTool(tool);
    const message = `${failureMessage(err, row)}${unsure ? " It isn't known whether the change was made: check before trying again." : ""}`;
    return connectedError(row.name, c.redact(message), tool.name);
  }
}

// ---------------------------------------------------------------------------
// The two tools
// ---------------------------------------------------------------------------

async function overview(ctx: ConnectedServersContext): Promise<Record<string, unknown>> {
  const rows: McpServer[] = await prisma.mcpServer.findMany({ where: { enabled: true }, orderBy: { name: "asc" } });
  const own = await Promise.all(rows.map((r) => isOwnServer(r, rowToConfig(r), ctx)));
  const servers = rows.filter((_, i) => !own[i]).map((r) => {
    const redact = redactorFor(r, rowToConfig(r));
    return mapStrings(serverOverview(r), redact);
  });
  return {
    servers,
    ...(servers.length === 0
      ? { hint: "No server is connected and switched on. The user can add one in Settings → MCP Servers." }
      : { hint: "Call this again with 'server' to see a server's tools." }),
  };
}

async function listTools(row: McpServer, wanted: string[] | null, signal?: AbortSignal): Promise<Record<string, unknown>> {
  return withServer(row, { signal }, async (c) => ({
    server: row.name,
    ...(row.guardrails?.trim() && { rules: row.guardrails.trim() }),
    note: OUTSIDE_DATA_NOTE,
    ...toolListing([...c.tools.values()], wanted, c.redact),
  }));
}

function wantedTools(input: Input): string[] | null {
  const names = Array.isArray(input.tools) ? input.tools.filter((t): t is string => typeof t === "string" && t !== "").slice(0, 20) : [];
  return names.length ? names : null;
}

/**
 * Handles the assistant's call: runs it, or returns the card it has to wait on. A tool that isn't
 * clearly read-only always waits, whatever the rules allow; a read-only one waits only when a rule
 * names it, and nothing is contacted before approval when a rule covers the server's credentials.
 */
export async function prepareConnectedCall(name: string, input: Input, ctx: ConnectedServersContext, signal?: AbortSignal): Promise<PreparedCall> {
  const asResult = (result: Record<string, unknown>): PreparedCall => ({ kind: "result", result, isError: result.error !== undefined });
  const server = text(input.server);
  if (name === LIST_CONNECTED_TOOLS && !server) return asResult(await overview(ctx));

  const found = await findServer(server, ctx);
  if ("error" in found) return failed(found.error);
  const { row } = found;
  const rules = await loadRules();
  const secretReason = credentialRule(rules, row);
  const target = serverFingerprint(row);

  if (name === LIST_CONNECTED_TOOLS) {
    const wanted = wantedTools(input);
    if (secretReason) {
      return { kind: "confirm", toolName: name, input: { server: row.name, ...(wanted && { tools: wanted }), target }, summary: lookupSummary(row.name, secretReason) };
    }
    return asResult(await listTools(row, wanted, signal));
  }

  const toolName = typeof input.tool === "string" ? input.tool : "";
  if (!toolName) return failed(connectedError(row.name, "name the tool to call. list_connected_tools with this server shows them."));
  if (input.arguments !== undefined && (input.arguments === null || typeof input.arguments !== "object" || Array.isArray(input.arguments))) {
    return failed(connectedError(row.name, "'arguments' must be an object that matches the tool's input schema.", toolName));
  }
  const args = (input.arguments ?? {}) as Input;

  const confirm = (reason: string, destructive: boolean): PreparedCall => {
    const summary = callSummary(row.name, toolName, args, reason, destructive);
    if (!summary) return failed(connectedError(row.name, "the arguments are too long to show the user in full, so this can't be put up for approval here. Shorten them, or create a task for it.", toolName));
    return { kind: "confirm", toolName: name, input: { server: row.name, tool: toolName, arguments: args, target }, summary };
  };
  if (secretReason) return confirm(`${secretReason}. Whether this tool only reads isn't known until then`, false);

  let ask: PreparedCall | null = null;
  const result = await withServer(row, { signal, tool: toolName }, async (c) => {
    const tool = c.tools.get(toolName);
    if (!tool) return noSuchTool(row.name, toolName);
    const readOnly = isReadOnlyTool(tool);
    const verdict = evaluateRules(rules, { agentId: null }, { action: "external_tool", tool: `${row.name}/${toolName}`, readOnly });
    if (!readOnly || verdict.required) {
      ask = confirm(readOnly ? verdict.reason : "The server doesn't mark this tool as read-only, so it may change something", tool.annotations?.destructiveHint === true);
      return {};
    }
    return sendCall(c, row, tool, args, signal);
  });
  return ask ?? asResult(result);
}

/** Runs an approved lookup or call, after checking the server is still the one on the card. */
export async function executeConnectedCall(name: string, input: Input, ctx: ConnectedServersContext): Promise<Record<string, unknown>> {
  const found = await findServer(text(input.server), ctx);
  if ("error" in found) return found.error;
  const { row } = found;
  if (input.target !== serverFingerprint(row)) {
    return connectedError(row.name, "this server's settings changed after the request was prepared, so nothing was sent. Prepare it again.");
  }
  if (name === LIST_CONNECTED_TOOLS) return listTools(row, wantedTools(input));
  if (name !== CALL_CONNECTED_TOOL || typeof input.tool !== "string") return connectedError(row.name, "this request can't be run. Prepare it again.");
  const toolName = input.tool;
  const args = (input.arguments && typeof input.arguments === "object" ? input.arguments : {}) as Input;
  return withServer(row, { tool: toolName }, async (c) => {
    const tool = c.tools.get(toolName);
    return tool ? sendCall(c, row, tool, args) : noSuchTool(row.name, toolName);
  });
}
