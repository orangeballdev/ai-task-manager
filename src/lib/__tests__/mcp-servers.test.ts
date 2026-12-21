/**
 * Unit tests for external MCP servers given to agents (src/lib/mcp-servers.ts).
 *
 * Run with:
 *   npx tsx --test src/lib/__tests__/mcp-servers.test.ts
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  MCP_GUARDRAILS_MAX,
  MCP_SECRET_MASK,
  buildClaudeMcpConfig,
  connectionChanged,
  createSseParser,
  describeHttpFailure,
  describeTestSuccess,
  isAuthErrorMessage,
  isMcpTestStatus,
  mcpServerAuthStatus,
  toMcpServerSummary,
  buildCodexMcpArgs,
  buildMcpServersPrompt,
  formatKeyValueLines,
  parseKeyValueLines,
  providerSupportsMcp,
  rowToConfig,
  toPublicMcpServer,
  validateMcpServerInput,
  type McpServerConfig,
  type McpServerRow,
} from "../mcp-servers";

function row(overrides: Partial<McpServerRow> = {}): McpServerRow {
  return {
    id: "s1",
    name: "pg",
    description: null,
    transport: "stdio",
    command: "npx",
    args: JSON.stringify(["-y", "server-postgres"]),
    env: JSON.stringify({ PGPASSWORD: "secret" }),
    url: null,
    headers: "{}",
    enabled: true,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...overrides,
  };
}

const stdio: McpServerConfig = { name: "pg", transport: "stdio", command: "npx", args: ["-y", "pkg"], env: { TOKEN: "a\"b" }, headers: {} };
const http: McpServerConfig = { name: "linear", transport: "http", url: "https://mcp.linear.app/mcp", args: [], env: {}, headers: { Authorization: "Bearer x" } };
const sse: McpServerConfig = { name: "old", transport: "sse", url: "https://example.com/sse", args: [], env: {}, headers: {} };

describe("validateMcpServerInput", () => {
  it("accepts a stdio server", () => {
    const r = validateMcpServerInput({ name: "pg", transport: "stdio", command: " npx ", args: ["-y", "pkg"], env: { A: "1" } });
    assert.ok(r.ok);
    assert.equal(r.data.command, "npx");
    assert.deepEqual(JSON.parse(r.data.args), ["-y", "pkg"]);
    assert.deepEqual(JSON.parse(r.data.env), { A: "1" });
    assert.equal(r.data.url, null);
    assert.equal(r.data.enabled, true);
  });

  it("accepts a remote server and drops stdio fields", () => {
    const r = validateMcpServerInput({ name: "linear", transport: "http", url: "https://x.dev/mcp", command: "ignored", headers: { Authorization: "Bearer t" } });
    assert.ok(r.ok);
    assert.equal(r.data.command, null);
    assert.equal(r.data.url, "https://x.dev/mcp");
    assert.deepEqual(JSON.parse(r.data.headers), { Authorization: "Bearer t" });
  });

  it("rejects bad names, transports, missing command/url and bad keys", () => {
    assert.equal(validateMcpServerInput({ name: "has space", command: "x" }).ok, false);
    assert.equal(validateMcpServerInput({ name: "a.b", command: "x" }).ok, false);
    assert.equal(validateMcpServerInput({ name: "ok", transport: "ws", command: "x" }).ok, false);
    assert.equal(validateMcpServerInput({ name: "ok", transport: "stdio" }).ok, false);
    assert.equal(validateMcpServerInput({ name: "ok", transport: "http", url: "not a url" }).ok, false);
    assert.equal(validateMcpServerInput({ name: "ok", transport: "http", url: "ftp://x" }).ok, false);
    assert.equal(validateMcpServerInput({ name: "ok", command: "x", env: { "BAD-KEY": "1" } }).ok, false);
    assert.equal(validateMcpServerInput({ name: "ok", command: "x", args: "nope" }).ok, false);
    assert.equal(validateMcpServerInput(null).ok, false);
  });

  it("keeps stored fields on partial update and masked secrets", () => {
    const existing = row();
    const r = validateMcpServerInput({ enabled: false, env: { PGPASSWORD: MCP_SECRET_MASK, NEW: "v" } }, existing);
    assert.ok(r.ok);
    assert.equal(r.data.name, "pg");
    assert.equal(r.data.command, "npx");
    assert.equal(r.data.enabled, false);
    assert.deepEqual(JSON.parse(r.data.args), ["-y", "server-postgres"]);
    assert.deepEqual(JSON.parse(r.data.env), { PGPASSWORD: "secret", NEW: "v" });
  });

  it("removes secrets left out of an update", () => {
    const r = validateMcpServerInput({ env: {} }, row());
    assert.ok(r.ok);
    assert.deepEqual(JSON.parse(r.data.env), {});
  });
});

describe("toPublicMcpServer", () => {
  it("masks env and header values", () => {
    const pub = toPublicMcpServer(row({ headers: JSON.stringify({ Authorization: "Bearer t" }) }));
    assert.deepEqual(pub.env, { PGPASSWORD: MCP_SECRET_MASK });
    assert.deepEqual(pub.headers, { Authorization: MCP_SECRET_MASK });
    assert.deepEqual(pub.args, ["-y", "server-postgres"]);
  });

  it("tolerates corrupt JSON columns", () => {
    const cfg = rowToConfig(row({ args: "nope", env: "[1]", transport: "weird" }));
    assert.deepEqual(cfg.args, []);
    assert.deepEqual(cfg.env, {});
    assert.equal(cfg.transport, "stdio");
  });
});

describe("parseKeyValueLines / formatKeyValueLines", () => {
  it("parses env and header lines, skipping blanks and comments", () => {
    assert.deepEqual(parseKeyValueLines("A=1\n\n# c\nB = x=y ", "env"), { ok: true, value: { A: "1", B: "x=y" } });
    assert.deepEqual(parseKeyValueLines("Authorization: Bearer a:b", "headers"), { ok: true, value: { Authorization: "Bearer a:b" } });
  });

  it("reports bad lines", () => {
    assert.equal(parseKeyValueLines("novalue", "env").ok, false);
    assert.equal(parseKeyValueLines("1BAD=x", "env").ok, false);
    assert.equal(parseKeyValueLines("Bad Header: x", "headers").ok, false);
  });

  it("round-trips", () => {
    const env = { A: "1", B: MCP_SECRET_MASK };
    const parsed = parseKeyValueLines(formatKeyValueLines(env, "env"), "env");
    assert.deepEqual(parsed, { ok: true, value: env });
    const headers = { "X-Key": "v" };
    assert.deepEqual(parseKeyValueLines(formatKeyValueLines(headers, "headers"), "headers"), { ok: true, value: headers });
  });
});

describe("buildClaudeMcpConfig", () => {
  it("emits stdio, http and sse entries", () => {
    assert.deepEqual(buildClaudeMcpConfig([stdio, http, sse]), {
      mcpServers: {
        pg: { type: "stdio", command: "npx", args: ["-y", "pkg"], env: { TOKEN: "a\"b" } },
        linear: { type: "http", url: "https://mcp.linear.app/mcp", headers: { Authorization: "Bearer x" } },
        old: { type: "sse", url: "https://example.com/sse" },
      },
    });
  });
});

describe("buildCodexMcpArgs", () => {
  it("emits --config overrides and skips SSE", () => {
    const { args, skipped } = buildCodexMcpArgs([stdio, http, sse]);
    assert.deepEqual(skipped, ["old"]);
    assert.deepEqual(args, [
      "--config", 'mcp_servers.pg.command="npx"',
      "--config", 'mcp_servers.pg.args=["-y", "pkg"]',
      "--config", 'mcp_servers.pg.env={ "TOKEN" = "a\\"b" }',
      "--config", 'mcp_servers.linear.url="https://mcp.linear.app/mcp"',
      "--config", 'mcp_servers.linear.http_headers={ "Authorization" = "Bearer x" }',
    ]);
  });
});

describe("buildMcpServersPrompt / providerSupportsMcp", () => {
  it("lists servers, empty for none", () => {
    assert.equal(buildMcpServersPrompt([]), "");
    const p = buildMcpServersPrompt([{ name: "pg", description: "Prod read replica", transport: "stdio" }]);
    assert.match(p, /## MCP Servers/);
    assert.match(p, /\*\*pg\*\* — Prod read replica/);
  });

  it("only CLI providers support MCP", () => {
    assert.equal(providerSupportsMcp("cli"), true);
    assert.equal(providerSupportsMcp("codex-cli"), true);
    assert.equal(providerSupportsMcp("api"), false);
    assert.equal(providerSupportsMcp("openai"), false);
  });
});

describe("guardrails", () => {
  const base = { name: "social", transport: "http", url: "https://mcp.example.com/mcp" };

  it("are trimmed, cleared when blank and kept when omitted on update", () => {
    const created = validateMcpServerInput({ ...base, guardrails: "  Never publish content.  " });
    assert.ok(created.ok);
    assert.equal(created.data.guardrails, "Never publish content.");
    assert.equal((validateMcpServerInput({ ...base, guardrails: "   " }) as { ok: true; data: { guardrails: unknown } }).data.guardrails, null);
    const row = { id: "1", ...created.data, createdAt: new Date(), updatedAt: new Date() };
    const updated = validateMcpServerInput({ enabled: false }, row);
    assert.ok(updated.ok);
    assert.equal(updated.data.guardrails, "Never publish content.");
    const cleared = validateMcpServerInput({ guardrails: null }, row);
    assert.ok(cleared.ok);
    assert.equal(cleared.data.guardrails, null);
  });

  it("rejects non-strings and overlong text", () => {
    assert.equal(validateMcpServerInput({ ...base, guardrails: 5 }).ok, false);
    assert.equal(validateMcpServerInput({ ...base, guardrails: "x".repeat(MCP_GUARDRAILS_MAX + 1) }).ok, false);
  });

  it("are added to the prompt per server, only when set", () => {
    const p = buildMcpServersPrompt([
      { name: "social", description: null, transport: "http", guardrails: "Never publish content.\nDrafts only." },
      { name: "pg", description: null, transport: "stdio", guardrails: null },
    ]);
    assert.match(p, /### MCP server guardrails/);
    assert.match(p, /take precedence over the task description/);
    assert.match(p, /\*\*social\*\*:\n> Never publish content\.\n> Drafts only\./);
    assert.doesNotMatch(p, /\*\*pg\*\*:/);
    assert.doesNotMatch(buildMcpServersPrompt([{ name: "pg", transport: "stdio" }]), /guardrails/);
  });

  it("show in the public view with the last test result", () => {
    const now = new Date();
    const pub = toPublicMcpServer({
      id: "1", name: "social", description: null, transport: "http", command: null, args: "[]", env: "{}",
      url: "https://x", headers: '{"Authorization":"Bearer s"}', guardrails: "No publishing", enabled: true,
      lastTestStatus: "auth_required", lastTestMessage: "Not authenticated", lastTestedAt: now, createdAt: now, updatedAt: now,
    });
    assert.equal(pub.guardrails, "No publishing");
    assert.deepEqual(pub.lastTest, { status: "auth_required", message: "Not authenticated", testedAt: now });
    assert.equal(pub.headers.Authorization, MCP_SECRET_MASK);
  });
});

describe("connection test helpers", () => {
  it("parses SSE split across chunks", () => {
    const parser = createSseParser();
    assert.deepEqual(parser.push("event: endpoint\ndata: /messages?s"), []);
    assert.deepEqual(parser.push("ession=1\n\n: ping\n\ndata: {\"a\":\r\ndata: 1}\r\n\r\n"), [
      { event: "endpoint", data: "/messages?session=1" },
      { event: "message", data: "{\"a\":\n1}" },
    ]);
  });

  it("classifies HTTP failures", () => {
    const unauth = describeHttpFailure(401, 'Bearer resource_metadata="https://x/.well-known/oauth-protected-resource"', "");
    assert.equal(unauth.status, "auth_required");
    assert.match(unauth.message, /Not authenticated \(HTTP 401/);
    assert.match(unauth.message, /Authorization: Bearer/);
    assert.equal(describeHttpFailure(403, null, "nope").status, "auth_required");
    assert.equal(describeHttpFailure(404, null, "").status, "error");
    assert.match(describeHttpFailure(500, null, "boom\n  stack").message, /HTTP 500: boom stack/);
  });

  it("recognises auth error messages", () => {
    assert.equal(isAuthErrorMessage("Unauthorized: invalid token"), true);
    assert.equal(isAuthErrorMessage("Invalid API key"), true);
    assert.equal(isAuthErrorMessage("Method not found"), false);
  });

  it("summarises success and detects connection changes", () => {
    assert.equal(describeTestSuccess({ serverName: "social", serverVersion: "1.2", tools: ["a"] }),
      "Connected and authenticated — social 1.2 offers 1 tool.");
    assert.equal(isMcpTestStatus("connected"), true);
    assert.equal(isMcpTestStatus("nope"), false);
    const conn = { transport: "http", command: null, args: "[]", env: "{}", url: "https://a", headers: "{}", authType: "none" as const, oauthClientId: null };
    assert.equal(connectionChanged(conn, { ...conn, transport: "http" }), false);
    assert.equal(connectionChanged(conn, { ...conn, transport: "http", headers: '{"A":"b"}' }), true);
    assert.equal(connectionChanged(conn, { ...conn, transport: "http", authType: "oauth" }), true);
  });
});

describe("mcpServerAuthStatus / toMcpServerSummary", () => {
  const base: McpServerRow = {
    id: "s1", name: "notion", description: null, transport: "http", command: null, args: "[\"--token\", \"tm_mcp_secret\"]",
    env: "{\"API_KEY\":\"sk-live-123\"}", url: "https://mcp.example.com/mcp", headers: "{\"Authorization\":\"Bearer abc\"}",
    enabled: true, authType: "oauth", oauthAccessToken: "at-1", oauthRefreshToken: "rt-1", oauthClientSecret: "cs-1",
    createdAt: new Date(0), updatedAt: new Date(0),
  };
  const now = new Date("2026-12-21T12:00:00Z");

  it("derives the OAuth state without exposing it", () => {
    assert.equal(mcpServerAuthStatus(base, now), "signed_in");
    assert.equal(mcpServerAuthStatus({ ...base, oauthAccessToken: null }, now), "sign_in_required");
    assert.equal(mcpServerAuthStatus({ ...base, oauthRefreshToken: null, oauthExpiresAt: new Date("2026-12-21T11:00:00Z") }, now), "expired");
    assert.equal(mcpServerAuthStatus({ ...base, oauthExpiresAt: new Date("2026-12-21T11:00:00Z") }, now), "signed_in", "a refresh token renews it");
    assert.equal(mcpServerAuthStatus({ ...base, authType: "none" }, now), "none");
    assert.equal(mcpServerAuthStatus({ ...base, authType: "none", lastTestStatus: "auth_required" }, now), "auth_required");
    // stdio servers never use OAuth.
    assert.equal(mcpServerAuthStatus({ ...base, transport: "stdio" }, now), "none");
  });

  it("returns no credentials: no args, env, headers, tokens or client secret", () => {
    const remote = toMcpServerSummary({ ...base, lastTestStatus: "connected", lastTestMessage: "ok", lastTestedAt: now }, now);
    assert.equal(remote.url, "https://mcp.example.com/mcp");
    assert.equal(remote.command, null);
    assert.equal(remote.authStatus, "signed_in");
    assert.deepEqual(remote.lastTest, { status: "connected", message: "ok", testedAt: now.toISOString() });
    const local = toMcpServerSummary({ ...base, transport: "stdio", command: "npx", url: null, authType: "none" }, now);
    assert.equal(local.command, "npx");
    assert.equal(local.url, null);
    for (const s of [remote, local]) {
      const text = JSON.stringify(s);
      for (const secret of ["tm_mcp_secret", "sk-live-123", "Bearer abc", "at-1", "rt-1", "cs-1"]) assert.ok(!text.includes(secret), secret);
      assert.deepEqual(Object.keys(s).sort(), ["authStatus", "authType", "command", "description", "enabled", "id", "lastTest", "name", "transport", "url"]);
    }
  });
});
