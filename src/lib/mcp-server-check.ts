/**
 * "Test connection" for Settings → MCP Servers: connects to a server the way an
 * agent's MCP client would and reports whether it's reachable *and* authenticated.
 *
 * The standard MCP lifecycle is used for every transport:
 *   1. `initialize` (capabilities + protocol version handshake)
 *   2. `notifications/initialized`
 *   3. `tools/list` — succeeds only once the server accepts our credentials, so
 *      this is what "authenticated" means here.
 *
 * Transports: stdio (spawn the command, newline-delimited JSON-RPC), Streamable
 * HTTP (POST per message, JSON or SSE answers, `Mcp-Session-Id`), and legacy SSE
 * (GET an event stream, POST to the `endpoint` it announces, answers arrive on
 * the stream). Pure parsing/classification is in mcp-servers.ts (unit-tested).
 *
 * Runs in the app process, so stdio commands are started on the app host — the
 * same image as the worker in the Docker/Helm deployments.
 *
 * The same sessions carry agent runs' calls through the MCP relay (openMcpSession(), used by
 * src/lib/mcp-relay-runtime.ts) and the assistant chat's (src/lib/connected-servers-runtime.ts).
 */
import { spawnMcpServer } from "./agent-sandbox-runtime";
import { agentBaseEnv } from "./agent-env";
import { httpFetch } from "./http-fetch";
import {
  MCP_TEST_PROTOCOL_VERSION,
  McpTestError,
  createSseParser,
  describeHttpFailure,
  describeTestSuccess,
  isAuthErrorMessage,
  type McpServerConfig,
  type McpTestResult,
} from "@/lib/mcp-servers";

export const MCP_TEST_TIMEOUT_MS = 30_000;

type JsonRpcMessage = {
  jsonrpc: "2.0";
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
};

/** One connected session: send a request and wait for its answer, or send a notification. */
export interface McpSession {
  request(method: string, params: unknown): Promise<unknown>;
  notify(method: string, params?: unknown): Promise<void>;
  close(): Promise<void>;
}

/** The server itself answered with a JSON-RPC error (the connection works). */
export class McpRpcError extends McpTestError {}

export interface McpSessionOptions {
  /** stdio only: working directory and base environment of the command (default: this process's). */
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Give up on an answer larger than this instead of holding it in memory (default: no limit). */
  maxResponseBytes?: number;
}

function tooLarge(max: number): McpTestError {
  return new McpTestError(`The server's answer was too large (over ${Math.round(max / 1_000_000)} MB). Ask it for less data.`);
}

/** The whole body as text, given up on once it passes `max` bytes. */
async function readText(res: Response, max?: number): Promise<string> {
  if (!max || !res.body) return res.text();
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let out = "";
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return out + decoder.decode();
      size += value.byteLength;
      if (size > max) throw tooLarge(max);
      out += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/** Opens a session over the server's transport. The caller sends `initialize` and closes it. */
export async function openMcpSession(server: McpServerConfig, signal: AbortSignal, opts: McpSessionOptions = {}): Promise<McpSession> {
  if (server.transport === "stdio") return openStdioSession(server, signal, opts);
  return server.transport === "sse" ? openSseSession(server, signal, opts.maxResponseBytes) : openHttpSession(server, signal, opts.maxResponseBytes);
}

const CLIENT_INFO = { name: "ai-task-manager", version: "1.0.0" };

export async function testMcpServer(server: McpServerConfig, timeoutMs = MCP_TEST_TIMEOUT_MS): Promise<McpTestResult> {
  const started = Date.now();
  const controller = new AbortController();
  let session: McpSession | null = null;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const timeout = new Promise<never>((_, reject) => {
    controller.signal.addEventListener("abort", () =>
      reject(new McpTestError(`Timed out after ${Math.round(timeoutMs / 1000)}s waiting for the server.`)), { once: true });
  });

  try {
    const run = async (): Promise<McpTestResult> => {
      session = await openMcpSession(server, controller.signal);

      const init = (await session.request("initialize", {
        protocolVersion: MCP_TEST_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: CLIENT_INFO,
      })) as { protocolVersion?: string; serverInfo?: { name?: string; version?: string } } | null;
      await session.notify("notifications/initialized");

      let list: { tools?: { name?: string }[] } | null;
      try {
        list = (await session.request("tools/list", {})) as typeof list;
      } catch (err) {
        if (err instanceof McpTestError) {
          throw new McpTestError(`Connected, but listing tools failed: ${err.message}`,
            err.status === "auth_required" || isAuthErrorMessage(err.message) ? "auth_required" : "error");
        }
        throw err;
      }
      const tools = (list?.tools ?? []).map((t) => t?.name).filter((n): n is string => typeof n === "string");
      const result = {
        serverName: init?.serverInfo?.name,
        serverVersion: init?.serverInfo?.version,
        protocolVersion: init?.protocolVersion,
        tools,
      };
      return { status: "connected", message: describeTestSuccess(result), ...result, durationMs: Date.now() - started };
    };
    return await Promise.race([run(), timeout]);
  } catch (err) {
    const e = toTestError(err);
    return { status: e.status, message: e.message, durationMs: Date.now() - started };
  } finally {
    clearTimeout(timer);
    controller.abort();
    await (session as McpSession | null)?.close().catch(() => {});
  }
}

/** Any failure as a message fit for the user ("Couldn't connect: …"). */
export function toTestError(err: unknown): McpTestError {
  if (err instanceof McpTestError) return err;
  const e = err as Error & { cause?: { code?: string; message?: string } };
  const cause = e?.cause?.code || e?.cause?.message;
  const msg = e instanceof Error ? e.message : String(err);
  return new McpTestError(`Couldn't connect: ${msg}${cause && !msg.includes(cause) ? ` (${cause})` : ""}`);
}

function rpcError(method: string, error: NonNullable<JsonRpcMessage["error"]>): McpRpcError {
  const text = `${method} returned error ${error.code}: ${error.message}`;
  return new McpRpcError(text, isAuthErrorMessage(error.message) ? "auth_required" : "error");
}

// ---------------------------------------------------------------------------
// stdio
// ---------------------------------------------------------------------------

function openStdioSession(server: McpServerConfig, signal: AbortSignal, opts: McpSessionOptions = {}): McpSession {
  if (!server.command) throw new McpTestError("No command configured.");
  const child = spawnMcpServer(server.command, server.args, {
    env: { ...(opts.env ?? agentBaseEnv()), ...server.env },
    cwd: opts.cwd,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  let buffer = "";
  let nextId = 1;
  const pending = new Map<number, { method: string; resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  let exited: McpTestError | null = null;

  const failAll = (err: McpTestError) => {
    exited = err;
    for (const p of pending.values()) p.reject(err);
    pending.clear();
  };
  const stderrTail = () => stderr.trim().split(/\r?\n/).slice(-3).join(" | ").slice(0, 300);

  // Whole characters only: a multi-byte one can be split across chunks.
  child.stdout.setEncoding("utf8");
  // Writing to a server that just died is reported through "exit", not as an uncaught error.
  child.stdin.on("error", () => {});
  child.on("error", (err: NodeJS.ErrnoException) => {
    failAll(new McpTestError(err.code === "ENOENT"
      ? `Command not found: "${server.command}". It must be installed on the host running the task manager.`
      : `Couldn't start the command: ${err.message}`));
  });
  child.on("exit", (code, sig) => {
    if (signal.aborted) return;
    const tail = stderrTail();
    failAll(new McpTestError(`The server exited (${sig ?? `code ${code}`}) before answering.${tail ? ` stderr: ${tail}` : ""}`,
      isAuthErrorMessage(tail) ? "auth_required" : "error"));
  });
  child.stderr.on("data", (d: Buffer) => {
    stderr = (stderr + d.toString()).slice(-4000);
  });
  child.stdout.on("data", (d: string) => {
    buffer += d;
    if (opts.maxResponseBytes && buffer.length > opts.maxResponseBytes) {
      buffer = "";
      failAll(tooLarge(opts.maxResponseBytes));
      child.kill("SIGTERM");
      return;
    }
    let nl: number;
    while ((nl = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      let msg: JsonRpcMessage;
      try { msg = JSON.parse(line); } catch { continue; } // servers sometimes log to stdout
      if (msg.method) {
        // A request from the server: answer pings, decline the rest (no client features offered).
        if (msg.id !== undefined && msg.id !== null) {
          try {
            write({ jsonrpc: "2.0", id: msg.id, ...(msg.method === "ping" ? { result: {} } : { error: { code: -32601, message: "Method not found" } }) });
          } catch { /* it exited */ }
        }
        continue;
      }
      if (typeof msg.id !== "number") continue;
      const p = pending.get(msg.id);
      if (!p) continue;
      pending.delete(msg.id);
      if (msg.error) p.reject(rpcError(p.method, msg.error));
      else p.resolve(msg.result ?? null);
    }
  });

  const write = (msg: JsonRpcMessage) => {
    if (exited) throw exited;
    child.stdin.write(JSON.stringify(msg) + "\n");
  };

  return {
    request(method, params) {
      return new Promise((resolve, reject) => {
        if (exited) return reject(exited);
        const id = nextId++;
        pending.set(id, { method, resolve, reject });
        try { write({ jsonrpc: "2.0", id, method, params }); } catch (e) { pending.delete(id); reject(e); }
      });
    },
    async notify(method, params) {
      write({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) });
    },
    async close() {
      child.stdin.end();
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); }, 2000).unref();
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Streamable HTTP
// ---------------------------------------------------------------------------

function openHttpSession(server: McpServerConfig, signal: AbortSignal, maxBytes?: number): McpSession {
  const url = server.url!;
  let sessionId: string | null = null;
  let protocolVersion: string | null = null;
  let nextId = 1;

  const headers = (): Record<string, string> => ({
    ...server.headers,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
    ...(protocolVersion ? { "MCP-Protocol-Version": protocolVersion } : {}),
  });

  const post = async (msg: JsonRpcMessage) => {
    const res = await httpFetch(url, { method: "POST", headers: headers(), body: JSON.stringify(msg), signal });
    if (!res.ok) {
      const body = await readText(res, maxBytes).catch(() => "");
      throw describeHttpFailure(res.status, res.headers.get("www-authenticate"), body);
    }
    const sid = res.headers.get("mcp-session-id");
    if (sid) sessionId = sid;
    return res;
  };

  return {
    async request(method, params) {
      const id = nextId++;
      const res = await post({ jsonrpc: "2.0", id, method, params });
      const type = res.headers.get("content-type") ?? "";
      let msg: JsonRpcMessage | null = null;
      if (type.includes("text/event-stream")) {
        msg = await readSseResponse(res, id, maxBytes);
      } else {
        const text = await readText(res, maxBytes);
        try {
          const parsed = JSON.parse(text);
          msg = Array.isArray(parsed) ? parsed.find((m) => m?.id === id) ?? null : parsed;
        } catch {
          throw new McpTestError(`The server didn't answer with JSON-RPC (content-type "${type || "none"}"). Is this an MCP endpoint?`);
        }
      }
      if (!msg) throw new McpTestError(`The server sent no answer to ${method}.`);
      if (msg.error) throw rpcError(method, msg.error);
      if (method === "initialize") {
        const v = (msg.result as { protocolVersion?: string } | undefined)?.protocolVersion;
        if (v) protocolVersion = v;
      }
      return msg.result ?? null;
    },
    async notify(method, params) {
      const res = await post({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) });
      await res.body?.cancel().catch(() => {});
    },
    async close() {
      if (!sessionId) return;
      // Best effort: tell the server it can drop the session.
      await httpFetch(url, { method: "DELETE", headers: headers(), signal: AbortSignal.timeout(3000) })
        .then((r) => r.body?.cancel())
        .catch(() => {});
    },
  };
}

/** Read an SSE response body until the JSON-RPC message answering `id` arrives. */
async function readSseResponse(res: Response, id: number, maxBytes?: number): Promise<JsonRpcMessage | null> {
  if (!res.body) return null;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const parser = createSseParser();
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return null;
      size += value.byteLength;
      if (maxBytes && size > maxBytes) throw tooLarge(maxBytes);
      for (const ev of parser.push(decoder.decode(value, { stream: true }))) {
        if (ev.event !== "message") continue;
        try {
          const msg = JSON.parse(ev.data) as JsonRpcMessage;
          if (msg.id === id && !msg.method) return msg;
        } catch { /* ignore non-JSON events */ }
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Legacy SSE (HTTP+SSE, protocol 2024-11-05)
// ---------------------------------------------------------------------------

async function openSseSession(server: McpServerConfig, signal: AbortSignal, maxBytes?: number): Promise<McpSession> {
  const url = server.url!;
  const res = await httpFetch(url, { method: "GET", headers: { ...server.headers, Accept: "text/event-stream" }, signal });
  if (!res.ok) {
    const body = await readText(res, maxBytes).catch(() => "");
    throw describeHttpFailure(res.status, res.headers.get("www-authenticate"), body);
  }
  if (!res.body) throw new McpTestError("The server returned an empty event stream.");

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const parser = createSseParser();
  const pending = new Map<number, { method: string; resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  let endpointResolve: (u: string) => void = () => {};
  let endpointReject: (e: Error) => void = () => {};
  const endpoint = new Promise<string>((resolve, reject) => { endpointResolve = resolve; endpointReject = reject; });
  let closed = false;
  let size = 0;

  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (maxBytes && size > maxBytes) throw tooLarge(maxBytes);
        for (const ev of parser.push(decoder.decode(value, { stream: true }))) {
          if (ev.event === "endpoint") {
            try { endpointResolve(new URL(ev.data.trim(), url).toString()); } catch { endpointReject(new McpTestError(`Invalid endpoint announced: ${ev.data}`)); }
            continue;
          }
          if (ev.event !== "message") continue;
          let msg: JsonRpcMessage;
          try { msg = JSON.parse(ev.data); } catch { continue; }
          if (typeof msg.id !== "number" || msg.method) continue;
          const p = pending.get(msg.id);
          if (!p) continue;
          pending.delete(msg.id);
          if (msg.error) p.reject(rpcError(p.method, msg.error));
          else p.resolve(msg.result ?? null);
        }
      }
      if (!closed) throw new McpTestError("The server closed the event stream.");
    } catch (err) {
      if (closed) return;
      const e = err instanceof McpTestError ? err : toTestError(err);
      endpointReject(e);
      for (const p of pending.values()) p.reject(e);
      pending.clear();
    }
  })();

  const postUrl = await endpoint;
  let nextId = 1;
  const post = async (msg: JsonRpcMessage) => {
    const r = await httpFetch(postUrl, {
      method: "POST",
      headers: { ...server.headers, "Content-Type": "application/json" },
      body: JSON.stringify(msg),
      signal,
    });
    if (!r.ok) {
      const body = await readText(r, maxBytes).catch(() => "");
      throw describeHttpFailure(r.status, r.headers.get("www-authenticate"), body);
    }
    await r.body?.cancel().catch(() => {});
  };

  return {
    request(method, params) {
      const id = nextId++;
      const answer = new Promise<unknown>((resolve, reject) => pending.set(id, { method, resolve, reject }));
      answer.catch(() => {}); // may settle before the POST does; the caller still sees it via the .then below
      return post({ jsonrpc: "2.0", id, method, params }).then(() => answer, (err) => {
        pending.delete(id);
        throw err;
      });
    },
    async notify(method, params) {
      await post({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) });
    },
    async close() {
      closed = true;
      await reader.cancel().catch(() => {});
    },
  };
}
