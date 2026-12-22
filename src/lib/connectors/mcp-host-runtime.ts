/**
 * Worker half of the connectors MCP server.
 *
 * The worker hosts one small Streamable-HTTP MCP endpoint on 127.0.0.1 (random port,
 * started on first use). Each task run that has connectors registers a context under a
 * random per-run bearer token; the agent CLI gets `http://127.0.0.1:<port>/mcp` plus
 * that token through the 0600 `--mcp-config` file (or Codex's http_headers override),
 * exactly like other MCP header secrets. The OAuth tokens themselves stay in this
 * process: the run token only reaches the run's own connectors and dies when the run
 * ends (`release()`), so nothing in the agent's environment or workspace is a
 * credential to the user's accounts.
 *
 * `prepareConnectors()` resolves a task's selection against the task owner's connected
 * accounts and returns the MCP server entry, prompt section and log summary for
 * runTask(). The MCP relay (src/lib/mcp-relay-runtime.ts) registers a run's external MCP
 * servers on the same host. Every tool call is written to the task log (formatAuditLine()).
 */
import http from "http";
import crypto from "crypto";
import fs from "fs/promises";
import path from "path";
import { prisma } from "@/lib/db";
import { resolveTaskOwnerId } from "@/lib/ssh-keys-store";
import { providerSupportsMcp, type McpServerConfig } from "@/lib/mcp-servers";
import { parseErrorResponse } from "@/lib/mcp/protocol";
import {
  CONNECTORS_MCP_SERVER_NAME,
  buildConnectorMcpServer,
  buildConnectorsPrompt,
  formatAuditLine,
  toolsForRun,
  type ConnectorMcpServer,
  type ConnectorRunDeps,
  type RunConnector,
} from "./mcp";
import { getConnectorType, normalizeConnectorSelection, type ConnectorRow } from "./registry";
import { createConnectorApi, ownerWhere, toRunConnector } from "./store";

const MAX_BODY_BYTES = 16 * 1024 * 1024;
/** A reply slower than this switches to an event stream with keep-alives, so clients don't time out. */
const SLOW_REPLY_MS = 10_000;

/** What a run token leads to: the connectors server, or the relay in front of one external server. */
export interface HostedMcpServer {
  handle(payload: unknown): ReturnType<ConnectorMcpServer["handle"]>;
}

interface RunEntry {
  taskId: string;
  server: HostedMcpServer;
}

const runs = new Map<string, RunEntry>();
let serverPromise: Promise<{ port: number }> | null = null;

function tokenKey(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function bearer(req: http.IncomingMessage): string | null {
  const h = req.headers.authorization;
  if (!h || !/^Bearer\s+/i.test(h)) return null;
  return h.replace(/^Bearer\s+/i, "").trim() || null;
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new Error("body too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function send(res: http.ServerResponse, status: number, body?: unknown) {
  if (body === undefined) {
    res.writeHead(status).end();
    return;
  }
  const json = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(json) }).end(json);
}

async function streamReply(res: http.ServerResponse, work: ReturnType<HostedMcpServer["handle"]>) {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
  res.write(": waiting\n\n");
  const beat = setInterval(() => res.write(": waiting\n\n"), SLOW_REPLY_MS);
  try {
    const reply = await work;
    for (const m of reply === null ? [] : Array.isArray(reply) ? reply : [reply]) res.write(`event: message\ndata: ${JSON.stringify(m)}\n\n`);
  } finally {
    clearInterval(beat);
    res.end();
  }
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (url.pathname !== "/mcp") return send(res, 404, { error: "not found" });
  const token = bearer(req);
  const entry = token ? runs.get(tokenKey(token)) : undefined;
  if (!entry) return send(res, 401, { error: "unauthorized" });
  if (req.method === "DELETE") return send(res, 204);
  // Stateless JSON-only server: no server-initiated stream.
  if (req.method !== "POST") return send(res, 405, { error: "method not allowed" });
  let payload: unknown;
  try {
    payload = JSON.parse(await readBody(req));
  } catch {
    return send(res, 400, parseErrorResponse());
  }
  const work = entry.server.handle(payload);
  if (/text\/event-stream/i.test(req.headers.accept ?? "")) {
    let timer: NodeJS.Timeout | undefined;
    const slow = await Promise.race([
      work.then(() => false),
      new Promise<true>((resolve) => { timer = setTimeout(() => resolve(true), SLOW_REPLY_MS); }),
    ]).finally(() => clearTimeout(timer));
    if (slow) return streamReply(res, work);
  }
  const reply = await work;
  if (reply === null) return send(res, 202);
  return send(res, 200, reply);
}

/** Starts the shared localhost server once per worker process. */
function ensureServer(): Promise<{ port: number }> {
  if (!serverPromise) {
    serverPromise = new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        handle(req, res).catch((err) => {
          console.error("[connectors] MCP request failed:", err instanceof Error ? err.message : err);
          if (!res.headersSent) send(res, 500, { error: "internal error" });
        });
      });
      // Never keep the worker alive just for this.
      server.unref();
      server.on("error", (err) => {
        serverPromise = null;
        reject(err);
      });
      server.listen(Number(process.env.CONNECTORS_MCP_PORT) || 0, "127.0.0.1", () => {
        const addr = server.address();
        resolve({ port: typeof addr === "object" && addr ? addr.port : 0 });
      });
    });
  }
  return serverPromise;
}

/** Registers a run's connectors; returns the URL + bearer token for the agent and a release function. */
export async function registerConnectorRun(taskId: string, server: HostedMcpServer): Promise<{ url: string; token: string; release: () => void }> {
  const { port } = await ensureServer();
  const token = crypto.randomBytes(32).toString("base64url");
  const key = tokenKey(token);
  runs.set(key, { taskId, server });
  return { url: `http://127.0.0.1:${port}/mcp`, token, release: () => void runs.delete(key) };
}

/** Resolves a workspace-relative path for uploads, refusing anything outside the workspace (symlinks included). */
export async function readWorkspaceFileSafely(workspaceRoot: string, relativePath: string, maxBytes: number): Promise<{ data: Buffer; name: string }> {
  const root = await fs.realpath(workspaceRoot);
  const target = path.resolve(root, relativePath);
  let real: string;
  try {
    real = await fs.realpath(target);
  } catch {
    throw new Error(`No file at '${relativePath}' in the workspace.`);
  }
  if (real !== root && !real.startsWith(`${root}${path.sep}`)) throw new Error("Only files inside the task workspace can be uploaded.");
  const stat = await fs.stat(real);
  if (!stat.isFile()) throw new Error(`'${relativePath}' isn't a file.`);
  if (stat.size > maxBytes) throw new Error(`'${relativePath}' is ${stat.size} bytes; the limit is ${maxBytes}.`);
  return { data: await fs.readFile(real), name: path.basename(real) };
}

export interface PreparedConnectors {
  /** The MCP server entry to hand to the agent (absent when nothing is mounted). */
  server: McpServerConfig | undefined;
  promptSection: string;
  /** Line for the task log, or "". */
  summary: string;
  cleanup: () => Promise<void>;
}

const NONE: PreparedConnectors = { server: undefined, promptSection: "", summary: "", cleanup: async () => {} };

/**
 * The task's selected connectors (Task.connectors), matched to the task owner's
 * connected accounts. Nothing the task didn't select is ever mounted.
 */
export async function prepareConnectors(opts: {
  taskId: string;
  selection: string | null | undefined;
  providerType: string;
  workspaceRoot: string | null;
  log: (line: string) => Promise<void>;
  /** Approval rules' gate for actions such as sending email (connectorApprovalGate()). */
  gate?: ConnectorRunDeps["gate"];
}): Promise<PreparedConnectors> {
  const selected = normalizeConnectorSelection(opts.selection);
  if (selected.length === 0) return NONE;
  if (!providerSupportsMcp(opts.providerType)) {
    return {
      ...NONE,
      promptSection: buildConnectorsPrompt([], selected.map((t) => ({ type: t, reason: "not supported by this provider" })), { supported: false }),
      summary: `Connectors not attached — the ${opts.providerType} provider doesn't support MCP. Requested: ${selected.join(", ")}`,
    };
  }

  const ownerUserId = await resolveTaskOwnerId(opts.taskId);
  const rows: ConnectorRow[] = await prisma.connector.findMany({ where: { type: { in: selected }, ...ownerWhere(ownerUserId) } });
  const connectors: RunConnector[] = [];
  const unavailable: { type: string; reason: string }[] = [];
  for (const type of selected) {
    const row = rows.find((r) => r.type === type);
    const name = getConnectorType(type)?.name ?? type;
    if (!row || !row.credentials) unavailable.push({ type, reason: `no ${name} account is connected${ownerUserId ? " for the task's owner" : ""} (the Connectors & Vault page).` });
    else if (row.status === "expired") unavailable.push({ type, reason: "the sign-in expired; the user must reconnect it on the Connectors & Vault page." });
    else {
      const rc = toRunConnector(row);
      if (rc) connectors.push(rc);
    }
  }
  const unavailableNote = unavailable.length ? `not available: ${unavailable.map((u) => `${u.type} (${u.reason})`).join("; ")}` : "";
  if (connectors.length === 0) {
    return { ...NONE, promptSection: buildConnectorsPrompt([], unavailable), summary: `Connectors ${unavailableNote}` };
  }

  const server = buildConnectorMcpServer(connectors, {
    apiFor: (c) => createConnectorApi(c.id, c.type),
    reload: async (c) => {
      const row = await prisma.connector.findUnique({ where: { id: c.id } });
      return row && row.credentials ? toRunConnector(row) : null;
    },
    audit: async (entry) => {
      await opts.log(formatAuditLine(entry)).catch(() => {});
    },
    onUsed: async (c) => {
      await prisma.connector.update({ where: { id: c.id }, data: { lastUsedAt: new Date() } }).catch(() => {});
    },
    readWorkspaceFile: opts.workspaceRoot
      ? (rel, max) => readWorkspaceFileSafely(opts.workspaceRoot!, rel, max)
      : undefined,
    gate: opts.gate,
  });
  const reg = await registerConnectorRun(opts.taskId, server);
  const describe = connectors.map((c) => {
    const writes = toolsForRun([c]).filter((t) => t.capability).length;
    return `${c.type}${c.accountLabel ? ` (${c.accountLabel})` : ""}${writes ? " [write]" : " [read-only]"}`;
  });
  return {
    server: {
      name: CONNECTORS_MCP_SERVER_NAME,
      description: "The user's connected accounts (the Connectors & Vault page).",
      transport: "http",
      args: [],
      env: {},
      url: reg.url,
      headers: { Authorization: `Bearer ${reg.token}` },
    },
    promptSection: buildConnectorsPrompt(connectors, unavailable),
    summary: [`Connectors: ${describe.join(", ")} — ${server.config.tools.length} tools`, unavailableNote].filter(Boolean).join(" | "),
    cleanup: async () => reg.release(),
  };
}
