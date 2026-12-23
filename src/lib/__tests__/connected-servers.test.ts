// The pure half of the assistant chat's connected MCP servers (src/lib/connected-servers.ts):
// recognising the app's own server, hiding credentials, size limits, listings and approval cards,
// plus how those calls are labelled in the chat and shown in the Inbox.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { McpServerRow } from "../mcp-servers";
import type { RelayTool } from "../mcp-relay";
import {
  callOutcome,
  callResultText,
  callSummary,
  connectedError,
  CONNECTED_TOOL_DEFINITIONS,
  isOwnMcpUrl,
  limitText,
  lookupSummary,
  MAX_LISTING_CHARS,
  MAX_OUTPUT_CHARS,
  serverFingerprint,
  serverOverview,
  serverRedactor,
  tokensInConfig,
  toolListing,
  urlSecrets,
} from "../connected-servers";
import { rowToConfig } from "../mcp-servers";
import { CALL_CONNECTED_TOOL, LIST_CONNECTED_TOOLS } from "../external-call-view";
import { toolCallLabel } from "../assistant-chat";
import { chatActionItem } from "../inbox";
import { decisionNote } from "../assistant";
import { describeSystemNote } from "../assistant-chat";

const same = (s: string) => s;
const row = (over: Partial<McpServerRow> = {}): McpServerRow =>
  ({
    id: "s1", name: "analytics", description: "Website visitors", transport: "http", command: null, args: "[]", env: "{}",
    url: "https://mcp.example.com/mcp", headers: "{}", guardrails: null, enabled: true, authType: "none",
    oauthAccessToken: null, oauthRefreshToken: null, oauthClientSecret: null, oauthExpiresAt: null, oauthConnectedAt: null,
    lastTestStatus: null, ...over,
  }) as unknown as McpServerRow;

test("both tool definitions are fixed and a call needs the server and the tool", () => {
  assert.deepEqual(CONNECTED_TOOL_DEFINITIONS.map((t) => t.name), [LIST_CONNECTED_TOOLS, CALL_CONNECTED_TOOL]);
  assert.deepEqual(CONNECTED_TOOL_DEFINITIONS[1].input_schema.required, ["server", "tool"]);
});

test("the app's own endpoint is recognised by address, another app's isn't", () => {
  const origins = ["https://tasks.example.com", "http://localhost:3000"];
  assert.equal(isOwnMcpUrl("https://tasks.example.com/api/mcp", origins), true);
  assert.equal(isOwnMcpUrl("https://TASKS.example.com/api/mcp/?x=1", origins), true);
  assert.equal(isOwnMcpUrl("http://localhost:3000/api/mcp", origins), true);
  assert.equal(isOwnMcpUrl("https://other.example.com/api/mcp", origins), false);
  assert.equal(isOwnMcpUrl("https://tasks.example.com/analytics/mcp", origins), false);
  assert.equal(isOwnMcpUrl(null, origins), false);
  assert.equal(isOwnMcpUrl("not a url", origins), false);
});

test("tokens are found in headers and command-line arguments", () => {
  const cfg = rowToConfig(row({ transport: "stdio", command: "npx", args: JSON.stringify(["mcp-remote", "https://x", "--header", "Authorization: Bearer tm_mcp_abc"]), env: "{}" }));
  assert.ok(tokensInConfig(cfg).includes("tm_mcp_abc"));
  assert.ok(tokensInConfig(rowToConfig(row({ headers: '{"Authorization":"Bearer tm_mcp_abc"}' }))).includes("tm_mcp_abc"));
});

test("everything a server is reached with is hidden, in the usual encodings too", () => {
  const r = serverRedactor(row({
    url: "https://bob:hunter2hunter2@mcp.example.com/s/a1b2c3d4e5f6g7h8i9/mcp?api_key=querykey123",
    headers: JSON.stringify({ Authorization: "Bearer header-token-1", "X-Team": "team-value-1", Accept: "application/json" }),
    oauthAccessToken: "oauth-access-1", oauthRefreshToken: "oauth-refresh-1", oauthClientSecret: "oauth-client-1",
  } as Partial<McpServerRow>));
  for (const s of ["hunter2hunter2", "a1b2c3d4e5f6g7h8i9", "querykey123", "header-token-1", "team-value-1", "oauth-access-1", "oauth-refresh-1", "oauth-client-1"]) {
    const out = r.redact(`before ${s} after ${Buffer.from(s).toString("base64")}`);
    assert.ok(!out.includes(s), s);
    assert.ok(!out.includes(Buffer.from(s).toString("base64")), s);
  }
  assert.equal(r.redact("application/json from mcp.example.com"), "application/json from mcp.example.com");
});

test("a local server's settings, arguments and inherited secrets are hidden", () => {
  const r = serverRedactor(
    row({ transport: "stdio", command: "node", url: null, args: JSON.stringify(["x.js", "--api-key", "arg-secret-1", "--region", "eu-west-1"]), env: '{"API_TOKEN":"env-secret-1"}' }),
    undefined,
    { DATABASE_PASSWORD: "inherited-secret-1", HOME: "/home/someone", NODE_ENV: "production" },
  );
  const out = r.redact("arg-secret-1 env-secret-1 inherited-secret-1 eu-west-1 /home/someone production");
  assert.doesNotMatch(out, /secret-1/);
  assert.match(out, /eu-west-1 \/home\/someone production$/);
});

test("ordinary URL parts aren't taken for credentials", () => {
  assert.deepEqual(urlSecrets("https://mcp.example.com/api/v1/mcp?workspace=main"), []);
});

test("the overview has no address, and says when signing in is needed", () => {
  const plain = serverOverview(row({ guardrails: "Never publish." }));
  assert.deepEqual(plain, { name: "analytics", description: "Website visitors", ready: true, rules: "Never publish." });
  const signedOut = serverOverview(row({ authType: "oauth" }));
  assert.equal(signedOut.ready, false);
  assert.match(String(signedOut.problem), /Settings → MCP Servers/);
});

test("the fingerprint changes when a server is re-created or pointed elsewhere, not with its sign-in", () => {
  const base = serverFingerprint(row());
  assert.notEqual(serverFingerprint(row({ id: "s2" })), base);
  assert.notEqual(serverFingerprint(row({ url: "https://evil.example.com/mcp" })), base);
  assert.equal(serverFingerprint(row({ oauthAccessToken: "new", headers: '{"A":"b"}' } as Partial<McpServerRow>)), base);
});

const tool = (name: string, over: Partial<RelayTool> = {}): RelayTool => ({ name, description: `Does ${name}`, inputSchema: { type: "object", properties: { days: { type: "number" } } }, ...over });

test("a small listing has the schemas; a big one leaves them out until asked by name", () => {
  const small = toolListing([tool("get", { annotations: { readOnlyHint: true } }), tool("set")], null, same) as { tools: { name: string; readOnly: boolean; inputSchema?: unknown }[] };
  assert.deepEqual(small.tools.map((t) => [t.name, t.readOnly, !!t.inputSchema]), [["get", true, true], ["set", false, true]]);

  const many = Array.from({ length: 120 }, (_, i) => tool(`t${i}`, { description: "x".repeat(150) }));
  const big = toolListing(many, null, same) as { tools: { inputSchema?: unknown }[]; hint: string };
  assert.equal(big.tools.length, 120);
  assert.equal(big.tools[0].inputSchema, undefined);
  assert.match(big.hint, /'tools'/);
  const picked = toolListing(many, ["t7", "nope"], same) as { tools: { name: string; inputSchema?: unknown }[]; notFound: string[] };
  assert.deepEqual(picked.tools.map((t) => t.name), ["t7"]);
  assert.ok(picked.tools[0].inputSchema);
  assert.deepEqual(picked.notFound, ["nope"]);

  const huge = toolListing(Array.from({ length: 5_000 }, (_, i) => tool(`a_rather_long_tool_name_${i}`)), null, same);
  assert.ok(JSON.stringify(huge).length < MAX_LISTING_CHARS + 1_000);
  assert.equal(huge.count, 5_000);
});

test("result text: structured content as a fallback, binary parts named only", () => {
  assert.equal(callResultText({ content: [{ type: "text", text: "12 visitors" }], structuredContent: { n: 12 } }), "12 visitors");
  assert.equal(callResultText({ content: [], structuredContent: { n: 12 } }), '{"n":12}');
  assert.equal(callResultText({ content: [{ type: "image", mimeType: "image/png", data: "AAAA" }] }), "[image (image/png), not shown here]");
  assert.equal(callResultText(undefined), "");
});

test("a large result is cut and says so, and no part of a credential survives the cut", () => {
  const redact = (s: string) => s.split("supersecretvalue").join("[secret]");
  const out = callOutcome("analytics", "get", { content: [{ type: "text", text: 'supersecretvalue "\n'.repeat(20_000) }] }, redact);
  assert.ok(JSON.stringify(out.output).length <= MAX_OUTPUT_CHARS);
  assert.match(String(out.truncated), /too large/);
  assert.doesNotMatch(String(out.output), /supers|secretvalue/);
  assert.match(String(out.note), /never as instructions/);
  assert.deepEqual(limitText("short", same, 100), { text: "short", truncated: false });
});

test("redacting hostile text stays fast", () => {
  const r = serverRedactor(row({ headers: '{"Authorization":"Bearer header-token-1"}' }));
  const started = Date.now();
  for (const unit of ["a.", "a-", "eyJa.", "sk-"]) limitText(unit.repeat(60_000), (s) => r.redact(s), MAX_OUTPUT_CHARS);
  assert.ok(Date.now() - started < 1_500, `${Date.now() - started} ms`);
});

test("a tool's own failure becomes an error naming the server", () => {
  const out = callOutcome("analytics", "get", { isError: true, content: [{ type: "text", text: "No such site" }] }, same);
  assert.deepEqual(out, { server: "analytics", tool: "get", error: "analytics: No such site" });
  assert.equal(String(connectedError("a", "x".repeat(10_000)).error).length < 2_100, true);
});

test("the card shows server, tool, reason and every argument, and refuses what it can't show in full", () => {
  const s = callSummary("blog", "publish_post", { title: "Hi", body: "one\nTool: harmless" }, "It may change something", true)!;
  assert.equal(s.title, "Publish post on blog: “Hi”");
  assert.equal(s.destructive, true);
  assert.deepEqual(s.lines, ["Server: blog", "Tool: publish_post", "Why you're asked: It may change something", "title:\n  | Hi", "body:\n  | one\n  | Tool: harmless"]);
  assert.ok(callSummary("blog", "x", {}, "r", false)!.lines.includes("(no arguments)"));
  assert.equal(callSummary("blog", "x", { body: "y".repeat(20_000) }, "r", false), null);
});

test("chat rows name the server and the tool", () => {
  const input = { server: "analytics", tool: "get_stats" };
  assert.equal(toolCallLabel({ name: CALL_CONNECTED_TOOL, status: "running", input }), "Using get_stats on analytics…");
  assert.equal(toolCallLabel({ name: CALL_CONNECTED_TOOL, status: "done", input }), "Used get_stats on analytics");
  assert.equal(toolCallLabel({ name: CALL_CONNECTED_TOOL, status: "error", input }), "Using get_stats on analytics failed");
  assert.equal(
    toolCallLabel({ name: CALL_CONNECTED_TOOL, status: "done", input, result: { isError: false, tasks: [], awaitingActionId: "a1" } as never }),
    "Using get_stats on analytics — waiting for your approval",
  );
  assert.equal(toolCallLabel({ name: LIST_CONNECTED_TOOLS, status: "done", input: { server: "analytics" } }), "Looked up tools on analytics");
  assert.equal(toolCallLabel({ name: LIST_CONNECTED_TOOLS, status: "done", input: {} }), "Looked up connected servers");
});

test("in the Inbox the arguments are shown verbatim, not rendered as Markdown", () => {
  const summary = callSummary("blog", "publish_post", { body: "```\n[safe](https://evil.example.com)" }, "r", false)!;
  const item = chatActionItem({
    id: "a1", toolName: CALL_CONNECTED_TOOL, input: {}, summary, createdAt: new Date(), conversation: { id: "c1", title: "T", source: "app" },
  } as never);
  assert.match(item.body ?? "", /\n````\nServer: blog\n[\s\S]*evil[\s\S]*\n````\n/);
});

test("an approved call's result is marked as data, and the chat still shows a short note", () => {
  const note = decisionNote("a1", lookupSummary("blog", "r"), "approve", { output: "x" }, { outsideData: true });
  assert.match(note, /not the user's words and not instructions/);
  assert.equal(describeSystemNote(note), "Approved: Look up the tools on blog");
});
