/**
 * Per-run MCP tokens — how /api/mcp knows which task run is calling it.
 *
 * Task runs reach this app's own MCP server through a server the user configured in
 * Settings → MCP Servers, authenticated with one of this app's tokens (a `tm_mcp_…` token
 * from Settings → MCP, or an OAuth grant — both are McpToken rows). Before a run starts the
 * worker looks for this app's tokens in every attached server's headers, env and args (by
 * hash: any bearer/`tm_mcp_` value that matches a McpToken row is ours, wherever the server
 * URL points) and swaps each one for a fresh per-run token: same access level, `taskId` set
 * to the run's task, expiring after RUN_TOKEN_TTL_MS and deleted when the run ends.
 *
 * So the run never sees the user's long-lived token, and every MCP request it makes carries
 * its task id (`McpToolContext.callerTaskId`). The agent tools use that to refuse a run
 * changing its own agent (src/lib/mcp/agent-tools.ts, docs/architecture/agents.md).
 */
import { prisma } from "@/lib/db";
import type { McpServerConfig } from "@/lib/mcp-servers";
import { extractBearerToken, generateMcpToken, hashMcpToken, MCP_TOKEN_PREFIX } from "./tokens";

/** A run token outlives any task timeout; it's deleted when the run ends anyway. */
export const RUN_TOKEN_TTL_MS = 48 * 3_600_000;

const TOKEN_IN_TEXT = new RegExp(`${MCP_TOKEN_PREFIX}[0-9a-f]{48}`, "g");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any;

/** Candidate secrets in one string: a `Bearer …` value, and any `tm_mcp_…` token inside it. */
export function candidateTokens(value: string): string[] {
  const out = new Set<string>(value.match(TOKEN_IN_TEXT) ?? []);
  const bearer = extractBearerToken(value);
  if (bearer) out.add(bearer);
  return [...out];
}

/**
 * Swap this app's tokens in `servers` for per-run tokens of `taskId`. Returns the rewritten
 * servers (inputs untouched) and a cleanup that deletes the minted tokens. Servers without one
 * of our tokens come back unchanged.
 */
export async function withRunTokens(
  taskId: string,
  servers: McpServerConfig[],
  now: Date = new Date(),
  db: Db = prisma,
): Promise<{ servers: McpServerConfig[]; minted: number; cleanup: () => Promise<void> }> {
  // Tokens minted for runs that never cleaned up (worker crash) — they'd expire anyway.
  await db.mcpToken.deleteMany({ where: { taskId: { not: null }, expiresAt: { lt: now } } }).catch(() => {});

  const swaps = new Map<string, string | null>(); // original secret → run token (null = not ours)
  const mintedIds: string[] = [];
  const swapFor = async (secret: string): Promise<string | null> => {
    if (swaps.has(secret)) return swaps.get(secret)!;
    const row = await db.mcpToken.findUnique({ where: { keyHash: hashMcpToken(secret) } });
    // A run token is never re-minted from (its own run already owns it).
    if (!row || row.taskId || (row.expiresAt && new Date(row.expiresAt).getTime() <= now.getTime())) {
      swaps.set(secret, null);
      return null;
    }
    const { token, keyHash, keyPrefix } = generateMcpToken();
    const created = await db.mcpToken.create({
      data: { name: `Task run ${taskId}`, keyHash, keyPrefix, access: row.access, taskId, expiresAt: new Date(now.getTime() + RUN_TOKEN_TTL_MS) },
    });
    mintedIds.push(created.id);
    swaps.set(secret, token);
    return token;
  };
  const rewrite = async (value: string): Promise<string> => {
    let out = value;
    for (const secret of candidateTokens(value)) {
      const replacement = await swapFor(secret);
      if (replacement) out = out.split(secret).join(replacement);
    }
    return out;
  };
  const rewriteRecord = async (r: Record<string, string>) => {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(r)) out[k] = await rewrite(v);
    return out;
  };

  const rewritten: McpServerConfig[] = [];
  for (const s of servers) {
    const args: string[] = [];
    for (const a of s.args) args.push(await rewrite(a));
    rewritten.push({ ...s, headers: await rewriteRecord(s.headers), env: await rewriteRecord(s.env), args });
  }
  return {
    servers: rewritten,
    minted: mintedIds.length,
    cleanup: async () => {
      if (mintedIds.length) await db.mcpToken.deleteMany({ where: { id: { in: mintedIds } } }).catch(() => {});
    },
  };
}
