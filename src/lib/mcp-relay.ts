// The MCP relay's pure core: what stands between an agent run and each external MCP server.
//
// Agents never talk to an external server directly. The worker keeps the server's address and
// credentials, and the agent gets a localhost endpoint (src/lib/mcp-relay-runtime.ts) that answers
// from here. Reading passes straight through; a tool call that may change something passes only
// if the injected gate allows it (mcpToolGate() in src/lib/approval-gates-runtime.ts).
//
// Everything fails closed: a tool counts as reading only when the server itself marks it
// `readOnlyHint: true` (and not destructive), methods not listed here are refused, and a gate that
// throws refuses the call. No I/O — unit-tested in src/lib/__tests__/mcp-relay.test.ts.
import { externalCallTitle } from "./external-call-view";
import { INVALID_REQUEST, METHOD_NOT_FOUND, type JsonRpcId, type JsonRpcResponse } from "./mcp/protocol";

export interface RelayTool {
  name: string;
  annotations?: { readOnlyHint?: unknown; destructiveHint?: unknown } | null;
  [key: string]: unknown;
}

/** A connected session with the real server. */
export interface RelayUpstream {
  /** The server's answer to `initialize`. */
  init: Record<string, unknown>;
  request(method: string, params: unknown): Promise<unknown>;
}

export interface RelayToolCall {
  server: string;
  tool: string;
  args: Record<string, unknown>;
  readOnly: boolean;
  /** The server is this app's own (it got a per-run token, mcp/run-tokens.ts), whatever its name. */
  ownServer?: boolean;
}

export type RelayGateResult = { allowed: true } | { allowed: false; message: string };

export interface RelayDeps {
  serverName: string;
  /** The live upstream session (connected on first use, reconnected after a failure). */
  upstream(): Promise<RelayUpstream>;
  gate(call: RelayToolCall): Promise<RelayGateResult>;
  audit?(call: RelayToolCall, outcome: "ok" | "error" | "blocked"): void | Promise<void>;
}

export interface McpRelay {
  /** Answers one HTTP POST body (a JSON-RPC message or batch). null = nothing to reply. */
  handle(payload: unknown): Promise<JsonRpcResponse | JsonRpcResponse[] | null>;
}

/** Methods that only read; forwarded as they are. tools/list and tools/call are handled below. */
const PASS_THROUGH = new Set([
  "resources/list",
  "resources/templates/list",
  "resources/read",
  "prompts/list",
  "prompts/get",
  "completion/complete",
]);

const MAX_TOOL_PAGES = 50;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Whether the server itself says this tool only reads. Anything unclear counts as a change. */
export function isReadOnlyTool(tool: RelayTool | undefined): boolean {
  return tool?.annotations?.readOnlyHint === true && tool.annotations.destructiveHint !== true;
}

/** The upstream's capabilities the relay can honour (no subscriptions or change notifications). */
export function relayCapabilities(upstream: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (isObject(upstream)) for (const k of ["tools", "resources", "prompts", "completions"]) if (upstream[k]) out[k] = {};
  return out;
}

function toolError(id: JsonRpcId, text: string): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], isError: true } };
}

function rpcError(id: JsonRpcId, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

/** Every tool the server offers, all pages. Shared with the assistant chat (connected-servers-runtime.ts). */
export async function listAllTools(up: Pick<RelayUpstream, "request">): Promise<Map<string, RelayTool>> {
  const found = new Map<string, RelayTool>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_TOOL_PAGES; page++) {
    const r = await up.request("tools/list", cursor ? { cursor } : {});
    const list = isObject(r) && Array.isArray(r.tools) ? r.tools : [];
    for (const t of list) if (isObject(t) && typeof t.name === "string") found.set(t.name, t as RelayTool);
    cursor = isObject(r) && typeof r.nextCursor === "string" && r.nextCursor ? r.nextCursor : undefined;
    if (!cursor) break;
  }
  return found;
}

export function createMcpRelay(deps: RelayDeps): McpRelay {
  // Kept per run: the server's own tool list decides what counts as reading.
  let tools: Map<string, RelayTool> | null = null;

  async function loadTools(): Promise<Map<string, RelayTool>> {
    tools = await listAllTools(await deps.upstream());
    return tools;
  }

  async function callTool(id: JsonRpcId, params: unknown): Promise<JsonRpcResponse> {
    const p = isObject(params) ? params : {};
    if (typeof p.name !== "string" || !p.name) return rpcError(id, INVALID_REQUEST, "tools/call needs a tool name.");
    const args = isObject(p.arguments) ? p.arguments : {};
    let known = tools ?? (await loadTools());
    if (!known.has(p.name)) known = await loadTools();
    const call: RelayToolCall = { server: deps.serverName, tool: p.name, args, readOnly: isReadOnlyTool(known.get(p.name)) };
    let verdict: RelayGateResult;
    try {
      verdict = await deps.gate(call);
    } catch (err) {
      verdict = { allowed: false, message: `This call was refused because the approval rules couldn't be checked: ${err instanceof Error ? err.message : String(err)}` };
    }
    if (!verdict.allowed) {
      await deps.audit?.(call, "blocked");
      return toolError(id, verdict.message);
    }
    try {
      // Only the name and the arguments that were checked are sent on.
      const result = await (await deps.upstream()).request("tools/call", { name: call.tool, arguments: call.args });
      await deps.audit?.(call, isObject(result) && result.isError === true ? "error" : "ok");
      return { jsonrpc: "2.0", id, result: result ?? {} };
    } catch (err) {
      await deps.audit?.(call, "error");
      return toolError(id, `${deps.serverName}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function handleOne(msg: unknown): Promise<JsonRpcResponse | null> {
    if (!isObject(msg)) return rpcError(null, INVALID_REQUEST, "Invalid request");
    const id = (typeof msg.id === "string" || typeof msg.id === "number" ? msg.id : null) as JsonRpcId;
    // Notifications and stray responses need no answer and aren't passed on.
    if (id === null || typeof msg.method !== "string") return null;
    try {
      if (msg.method === "ping") return { jsonrpc: "2.0", id, result: {} };
      if (msg.method === "initialize") {
        const { init } = await deps.upstream();
        return { jsonrpc: "2.0", id, result: { ...init, capabilities: relayCapabilities(init.capabilities) } };
      }
      if (msg.method === "tools/list") {
        // Every page at once, so the client never needs a cursor of ours.
        return { jsonrpc: "2.0", id, result: { tools: [...(await loadTools()).values()] } };
      }
      if (msg.method === "tools/call") return await callTool(id, msg.params);
      if (PASS_THROUGH.has(msg.method)) {
        return { jsonrpc: "2.0", id, result: (await (await deps.upstream()).request(msg.method, msg.params ?? {})) ?? {} };
      }
      return rpcError(id, METHOD_NOT_FOUND, `Method not available: ${msg.method}`);
    } catch (err) {
      return rpcError(id, -32000, `${deps.serverName}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return {
    async handle(payload) {
      if (!Array.isArray(payload)) return handleOne(payload);
      if (payload.length === 0) return rpcError(null, INVALID_REQUEST, "Empty batch");
      const replies: JsonRpcResponse[] = [];
      for (const m of payload) {
        const r = await handleOne(m);
        if (r) replies.push(r);
      }
      return replies.length > 0 ? replies : null;
    },
  };
}

// ---------------------------------------------------------------------------------------
// What the user sees when asked
// ---------------------------------------------------------------------------------------

/** Longest call shown for approval. Below every display limit, so nothing is approved unseen. */
export const MAX_CALL_DETAILS_CHARS = 16_000;

/**
 * The exact call, readable: one entry per argument, text with its real line breaks. Every line of
 * a value is prefixed, so text inside one argument can't pass itself off as another argument.
 */
export function describeExternalCall(server: string, tool: string, args: Record<string, unknown>): { title: string; details: string; args: string[] } {
  const quote = (text: string) => text.split(/\r\n|\n|\r|\u2028|\u2029/).map((l) => `  | ${l}`).join("\n");
  const lines = Object.entries(args).map(([k, v]) => {
    const key = /^[\w.-]{1,100}$/.test(k) ? k : JSON.stringify(k);
    if (typeof v === "string") return `${key}:\n${quote(v)}`;
    return v !== null && typeof v === "object" ? `${key}:\n${quote(JSON.stringify(v, null, 2))}` : `${key}: ${JSON.stringify(v)}`;
  });
  return {
    title: externalCallTitle(server, tool, args),
    details: [`Connection: ${server}`, `Tool: ${tool}`, "", lines.length ? lines.join("\n") : "(no arguments)"].join("\n"),
    args: lines,
  };
}
