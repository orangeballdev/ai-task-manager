/**
 * Worker half of the MCP relay (pure core: src/lib/mcp-relay.ts).
 *
 * `relayMcpServers()` takes the servers a run may use, credentials included, and returns
 * replacements that point at this process: `http://127.0.0.1:<port>/mcp` with a random per-run
 * bearer token, on the same localhost host as the connectors server. The real address, headers
 * and env stay here, and every tool call goes through `gate`.
 *
 * The upstream connection is opened on the first request and dropped after a connection failure,
 * so the next call reconnects. A failed call is never retried: it may have taken effect.
 */
import { registerConnectorRun } from "./connectors/mcp-host-runtime";
import { MCP_TEST_PROTOCOL_VERSION, type McpServerConfig } from "./mcp-servers";
import { McpRpcError, openMcpSession, type McpSession, type McpSessionOptions } from "./mcp-server-check";
import { createMcpRelay, type RelayDeps, type RelayUpstream } from "./mcp-relay";

const CONNECT_TIMEOUT_MS = 60_000;

export interface RelayOptions {
  gate: RelayDeps["gate"];
  audit?: RelayDeps["audit"];
  /** For local (stdio) servers: where they start and the environment they get. */
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export interface UpstreamOptions extends McpSessionOptions {
  connectTimeoutMs?: number;
}

/** One lazily opened connection to a server. Also used by the assistant chat (connected-servers-runtime.ts). */
export function createUpstream(server: McpServerConfig, opts: UpstreamOptions): { get(): Promise<RelayUpstream>; close(): Promise<void> } {
  let current: Promise<RelayUpstream> | null = null;
  let closed = false;
  const open = new Set<{ session: McpSession | null; controller: AbortController }>();

  const drop = async (entry: { session: McpSession | null; controller: AbortController }) => {
    open.delete(entry);
    await entry.session?.close().catch(() => {});
    entry.controller.abort();
  };

  async function connect(): Promise<RelayUpstream> {
    const entry: { session: McpSession | null; controller: AbortController } = { session: null, controller: new AbortController() };
    open.add(entry);
    let timer: NodeJS.Timeout | undefined;
    try {
      const handshake = (async () => {
        entry.session = await openMcpSession(server, entry.controller.signal, { cwd: opts.cwd, env: opts.env, maxResponseBytes: opts.maxResponseBytes });
        const init = await entry.session.request("initialize", {
          protocolVersion: MCP_TEST_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "ai-task-manager", version: "1.0.0" },
        });
        await entry.session.notify("notifications/initialized");
        return { session: entry.session, init };
      })();
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timed out connecting")), opts.connectTimeoutMs ?? CONNECT_TIMEOUT_MS);
      });
      const { session, init } = await Promise.race([handshake, timeout]);
      if (closed) throw new Error("the run has ended");
      const self: RelayUpstream = {
        init: (init && typeof init === "object" ? init : {}) as Record<string, unknown>,
        async request(method, params) {
          try {
            return await session.request(method, params);
          } catch (err) {
            // The server answered with an error: the connection is fine. Anything else: reconnect next time.
            if (!(err instanceof McpRpcError) && open.has(entry)) {
              current = null;
              await drop(entry);
            }
            throw err;
          }
        },
      };
      return self;
    } catch (err) {
      await drop(entry);
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    get() {
      if (closed) return Promise.reject(new Error("the run has ended"));
      if (!current) {
        const attempt = connect();
        current = attempt;
        attempt.catch(() => { if (current === attempt) current = null; });
      }
      return current;
    },
    async close() {
      closed = true;
      await Promise.all([...open].map(drop));
    },
  };
}

/** Replaces each server with a relayed one. If any can't be set up, none are handed out. */
export async function relayMcpServers(runId: string, servers: McpServerConfig[], opts: RelayOptions): Promise<{ servers: McpServerConfig[]; cleanup: () => Promise<void> }> {
  const cleanups: (() => Promise<void>)[] = [];
  const cleanup = async () => { await Promise.all(cleanups.map((c) => c().catch(() => {}))); };
  try {
    const out: McpServerConfig[] = [];
    for (const server of servers) {
      const upstream = createUpstream(server, { cwd: opts.cwd, env: opts.env });
      const relay = createMcpRelay({ serverName: server.name, upstream: () => upstream.get(), gate: opts.gate, audit: opts.audit });
      const reg = await registerConnectorRun(runId, relay);
      cleanups.push(async () => { reg.release(); await upstream.close(); });
      out.push({
        name: server.name,
        description: server.description,
        guardrails: server.guardrails,
        transport: "http",
        command: null,
        args: [],
        env: {},
        url: reg.url,
        headers: { Authorization: `Bearer ${reg.token}` },
      });
    }
    return { servers: out, cleanup };
  } catch (err) {
    await cleanup();
    throw err;
  }
}
