/**
 * Unit tests for connectors (src/lib/connectors/*): credential encryption, token
 * refresh, write-scope enforcement in the connectors MCP server, per-task connector
 * selection and the result size caps.
 *
 * Run with:
 *   npx tsx --test src/lib/__tests__/connectors.test.ts
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";

import {
  CONNECTOR_TYPE_IDS,
  capabilitiesNeedingConsent,
  capabilityGranted,
  getConnectorType,
  normalizeCapabilities,
  normalizeConnectorSelection,
  normalizeWorkloadDefaults,
  parseConnectorsInput,
  resolveTaskConnectors,
  scopesFor,
  serializeConnectors,
  toPublicConnector,
} from "../connectors/registry";
import { ConnectorDecryptError, decryptSecret, deriveConnectorKey, encryptSecret, openCredentials, sealCredentials } from "../connectors/crypto";
import {
  ConnectorExpiredError,
  OAUTH_PROVIDERS,
  OAuthTokenError,
  buildConnectorAuthorizationUrl,
  connectorTokenRequest,
  ensureFreshCredentials,
  grantedScopes,
  isPermanentGrantError,
  mergeTokens,
  parseConnectorTokenResponse,
  resolveOAuthClient,
} from "../connectors/oauth";
import {
  DEFAULT_CONTENT_CHARS,
  MAX_CONTENT_CHARS,
  MAX_PAGE_SIZE,
  capResult,
  clampPageSize,
  contentWindow,
  htmlToText,
  snippet,
} from "../connectors/limits";
import {
  blockedToolsForRun,
  buildConnectorMcpServer,
  buildConnectorsPrompt,
  checkToolAccess,
  formatAuditLine,
  redactSecrets,
  toolsForRun,
  type AuditEntry,
  type RunConnector,
} from "../connectors/mcp";
import { findConnectorTool } from "../connectors/tools";
import { buildRawEmail, messageBodyText } from "../connectors/tools/gmail";
import { driveQuote } from "../connectors/tools/google-drive";
import { propertyValue, textToBlocks } from "../connectors/tools/notion";
import type { ApiRequest, ConnectorApi } from "../connectors/tools/types";

const GMAIL_READ = "https://www.googleapis.com/auth/gmail.readonly";
const GMAIL_COMPOSE = "https://www.googleapis.com/auth/gmail.compose";
const GMAIL_SEND = "https://www.googleapis.com/auth/gmail.send";

function gmail(over: Partial<RunConnector> = {}): RunConnector {
  return { id: "c-gmail", type: "gmail", name: "Gmail", accountLabel: "me@example.com", capabilities: [], scopes: [GMAIL_READ], ...over };
}

/** A fake provider API: records calls and answers from a handler. */
function fakeApi(handler: (url: string, req: ApiRequest) => unknown = () => ({})) {
  const calls: { url: string; req: ApiRequest }[] = [];
  const api: ConnectorApi = {
    async json<T>(url: string, req: ApiRequest = {}) {
      calls.push({ url, req });
      return handler(url, req) as T;
    },
    async text(url, req = {}) {
      calls.push({ url, req });
      return { text: String(handler(url, req)), contentType: "text/plain", truncated: false };
    },
    async raw<T>(url: string, req: { method: string; headers: Record<string, string>; body: Buffer | string }) {
      calls.push({ url, req: { method: req.method as ApiRequest["method"] } });
      return handler(url, { method: req.method as ApiRequest["method"] }) as T;
    },
  };
  return { api, calls };
}

function rpc(method: string, params: Record<string, unknown> = {}, id = 1) {
  return { jsonrpc: "2.0", id, method, params };
}

// ---------------------------------------------------------------------------

describe("credential encryption", () => {
  const key = deriveConnectorKey("test-key");

  it("round-trips and uses a fresh IV each time", () => {
    const a = encryptSecret("hello", key);
    const b = encryptSecret("hello", key);
    assert.notEqual(a, b);
    assert.ok(a.startsWith("v1:"));
    assert.ok(!a.includes("hello"));
    assert.equal(decryptSecret(a, key), "hello");
  });

  it("rejects a wrong key or a tampered blob", () => {
    const blob = encryptSecret("secret", key);
    assert.throws(() => decryptSecret(blob, deriveConnectorKey("other")), ConnectorDecryptError);
    const raw = Buffer.from(blob.slice(3), "base64");
    raw[raw.length - 1] ^= 1;
    assert.throws(() => decryptSecret(`v1:${raw.toString("base64")}`, key), ConnectorDecryptError);
  });

  it("seals credentials without the token appearing in the stored value", () => {
    const sealed = sealCredentials({ accessToken: "ya29.TOKEN", refreshToken: "1//REFRESH", expiresAt: "2030-01-01T00:00:00.000Z" }, key);
    assert.ok(!sealed.includes("ya29") && !sealed.includes("REFRESH"));
    assert.deepEqual(openCredentials(sealed, key), { accessToken: "ya29.TOKEN", refreshToken: "1//REFRESH", expiresAt: "2030-01-01T00:00:00.000Z" });
  });
});

describe("token refresh", () => {
  const now = Date.parse("2026-12-20T12:00:00Z");
  const inAnHour = new Date(now + 3600_000).toISOString();
  const inAMinute = new Date(now + 60_000).toISOString();

  it("keeps a token that's still good for longer than the margin", async () => {
    let called = false;
    const r = await ensureFreshCredentials({ accessToken: "a", refreshToken: "r", expiresAt: inAnHour }, async () => {
      called = true;
      return { accessToken: "b" };
    }, { now });
    assert.equal(called, false);
    assert.equal(r.refreshed, false);
    assert.equal(r.credentials.accessToken, "a");
  });

  it("refreshes a token about to expire and keeps the old refresh token when none is returned", async () => {
    let usedRefresh = "";
    const r = await ensureFreshCredentials({ accessToken: "a", refreshToken: "r1", expiresAt: inAMinute }, async (rt) => {
      usedRefresh = rt;
      return { accessToken: "b", expiresAt: new Date(now + 3600_000) };
    }, { now });
    assert.equal(usedRefresh, "r1");
    assert.equal(r.refreshed, true);
    assert.deepEqual(r.credentials, { accessToken: "b", refreshToken: "r1", expiresAt: new Date(now + 3600_000).toISOString() });
  });

  it("stores a rotated refresh token", async () => {
    const r = await ensureFreshCredentials({ accessToken: "a", refreshToken: "r1", expiresAt: inAMinute }, async () => ({ accessToken: "b", refreshToken: "r2" }), { now });
    assert.equal(r.credentials.refreshToken, "r2");
    assert.equal(r.credentials.expiresAt, undefined);
  });

  it("forces a refresh after a 401 even when the token looks valid", async () => {
    const r = await ensureFreshCredentials({ accessToken: "a", refreshToken: "r", expiresAt: inAnHour }, async () => ({ accessToken: "b" }), { now, force: true });
    assert.equal(r.refreshed, true);
    assert.equal(r.credentials.accessToken, "b");
  });

  it("uses a token without expiry as is (Notion) and can't renew an expired one without a refresh token", async () => {
    const r = await ensureFreshCredentials({ accessToken: "a" }, async () => assert.fail("no refresh"), { now });
    assert.equal(r.credentials.accessToken, "a");
    await assert.rejects(
      ensureFreshCredentials({ accessToken: "a", expiresAt: inAMinute }, async () => ({ accessToken: "x" }), { now }),
      ConnectorExpiredError,
    );
  });

  it("treats invalid_grant as permanent and other failures as transient", () => {
    assert.equal(isPermanentGrantError(new OAuthTokenError("revoked", "invalid_grant")), true);
    assert.equal(isPermanentGrantError(new OAuthTokenError("slow", "temporarily_unavailable")), false);
    assert.equal(isPermanentGrantError(new Error("network")), false);
  });

  it("parses token responses, Notion's workspace and granted scopes", () => {
    const t = parseConnectorTokenResponse(200, { access_token: "ntn_x", token_type: "bearer", workspace_name: "Acme" }, now);
    assert.equal(t.workspaceName, "Acme");
    assert.throws(() => parseConnectorTokenResponse(400, { error: "invalid_grant" }), (e: unknown) => isPermanentGrantError(e));
    assert.deepEqual(grantedScopes({ accessToken: "a", scope: `${GMAIL_READ} openid` }, ["x"]), [GMAIL_READ, "openid"]);
    assert.deepEqual(grantedScopes({ accessToken: "a" }, ["x"]), ["x"]);
    assert.deepEqual(mergeTokens(null, { accessToken: "a" }), { accessToken: "a" });
  });

  it("builds provider token requests (Google form body, Notion JSON + Basic auth)", () => {
    const g = connectorTokenRequest(OAUTH_PROVIDERS.google, { clientId: "id", clientSecret: "sec" }, { grant_type: "refresh_token", refresh_token: "r" });
    assert.match(g.headers["Content-Type"], /x-www-form-urlencoded/);
    assert.equal(new URLSearchParams(g.body).get("client_secret"), "sec");
    const n = connectorTokenRequest(OAUTH_PROVIDERS.notion, { clientId: "id", clientSecret: "sec" }, { grant_type: "authorization_code", code: "c" });
    assert.equal(n.headers.Authorization, `Basic ${Buffer.from("id:sec").toString("base64")}`);
    assert.deepEqual(JSON.parse(n.body), { grant_type: "authorization_code", code: "c" });
  });

  it("asks Google for offline access with exactly the scopes requested", () => {
    const type = getConnectorType("gmail")!;
    const url = new URL(buildConnectorAuthorizationUrl({
      provider: OAUTH_PROVIDERS.google, clientId: "cid", redirectUri: "https://app/cb", state: "s", scopes: scopesFor(type, []), codeChallenge: "cc",
    }));
    assert.equal(url.searchParams.get("access_type"), "offline");
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    const scopes = url.searchParams.get("scope")!.split(" ");
    assert.ok(scopes.includes(GMAIL_READ));
    assert.ok(!scopes.includes(GMAIL_COMPOSE) && !scopes.includes(GMAIL_SEND), "read-only by default");
  });

  it("prefers env OAuth apps over settings and ignores half-configured ones", () => {
    const p = OAUTH_PROVIDERS.google;
    assert.equal(resolveOAuthClient(p, { [p.envClientId]: "e", [p.envClientSecret]: "es" }, { [p.settingClientId]: "s", [p.settingClientSecret]: "ss" })?.source, "env");
    assert.equal(resolveOAuthClient(p, { [p.envClientId]: "e" }, { [p.settingClientId]: "s", [p.settingClientSecret]: "ss" })?.clientId, "s");
    assert.equal(resolveOAuthClient(p, {}, { [p.settingClientId]: "s" }), null);
  });
});

describe("scopes and write capabilities", () => {
  const type = getConnectorType("gmail")!;

  it("requests write scopes only for opted-in capabilities", () => {
    assert.ok(!scopesFor(type, []).includes(GMAIL_COMPOSE));
    assert.ok(scopesFor(type, ["drafts"]).includes(GMAIL_COMPOSE));
    assert.ok(!scopesFor(type, ["drafts"]).includes(GMAIL_SEND));
    assert.deepEqual(normalizeCapabilities(type, '["send","bogus","drafts","send"]'), ["drafts", "send"]);
  });

  it("needs both the opt-in and the granted scope", () => {
    assert.equal(capabilityGranted(type, "drafts", [], [GMAIL_READ, GMAIL_COMPOSE]), false);
    assert.equal(capabilityGranted(type, "drafts", ["drafts"], [GMAIL_READ]), false);
    assert.equal(capabilityGranted(type, "drafts", ["drafts"], [GMAIL_READ, GMAIL_COMPOSE]), true);
    assert.deepEqual(capabilitiesNeedingConsent(type, ["drafts"], [GMAIL_READ]), ["drafts"]);
  });

  it("never returns credentials in the public view", () => {
    const view = toPublicConnector({
      id: "c", type: "gmail", name: "Gmail", ownerUserId: null, accountLabel: "a@b.c", status: "connected", statusMessage: null,
      credentials: "v1:secret", scopes: JSON.stringify([GMAIL_READ]), capabilities: '["drafts"]',
      connectedAt: null, lastUsedAt: null, lastTestedAt: null, createdAt: new Date(), updatedAt: new Date(),
    });
    assert.ok(!JSON.stringify(view).includes("v1:secret"));
    assert.equal(view.hasCredentials, true);
    assert.deepEqual(view.capabilitiesNeedingConsent, ["drafts"]);
  });
});

describe("scope enforcement in the connectors MCP server", () => {
  it("lists read tools only when write isn't enabled", () => {
    const names = toolsForRun([gmail()]).map((t) => t.name);
    assert.ok(names.includes("gmail_search_messages"));
    assert.ok(names.includes("gmail_read_thread"));
    assert.ok(!names.includes("gmail_create_draft"));
    assert.ok(!names.includes("gmail_send_message"));
    assert.deepEqual(blockedToolsForRun([gmail()]).map((b) => b.tool.name).sort(), ["gmail_create_draft", "gmail_send_message"]);
  });

  it("drafts don't imply sending", () => {
    const c = gmail({ capabilities: ["drafts"], scopes: [GMAIL_READ, GMAIL_COMPOSE] });
    const names = toolsForRun([c]).map((t) => t.name);
    assert.ok(names.includes("gmail_create_draft"));
    assert.ok(!names.includes("gmail_send_message"));
    const access = checkToolAccess(findConnectorTool("gmail_send_message")!, c);
    assert.equal(access.allowed, false);
  });

  it("blocks a write tool called without opt-in, without touching the API, and logs it", async () => {
    const audits: AuditEntry[] = [];
    const { api, calls } = fakeApi();
    const server = buildConnectorMcpServer([gmail()], { apiFor: () => api, audit: (e) => void audits.push(e) });
    const list = (await server.handle(rpc("tools/list"))) as { result: { tools: { name: string }[] } };
    assert.ok(!list.result.tools.some((t) => t.name === "gmail_create_draft"));
    const res = (await server.handle(rpc("tools/call", { name: "gmail_create_draft", arguments: { to: "a@b.c", subject: "x", body: "y" } }, 2))) as {
      result: { isError?: boolean; content: { text: string }[] };
    };
    assert.equal(res.result.isError, true);
    assert.match(res.result.content[0].text, /isn't enabled/);
    assert.equal(calls.length, 0);
    assert.equal(audits[0].outcome, "blocked");
    assert.match(formatAuditLine(audits[0]), /^Connector write blocked · Gmail · create_draft/);
  });

  it("re-checks write access on every call (turning it off mid-run takes effect)", async () => {
    const enabled = gmail({ capabilities: ["drafts"], scopes: [GMAIL_READ, GMAIL_COMPOSE] });
    let current: RunConnector = enabled;
    const { api, calls } = fakeApi(() => ({ id: "d1", message: { id: "m1" } }));
    const audits: AuditEntry[] = [];
    const server = buildConnectorMcpServer([enabled], { apiFor: () => api, reload: async () => current, audit: (e) => void audits.push(e) });
    const call = () => server.handle(rpc("tools/call", { name: "gmail_create_draft", arguments: { to: "a@b.c", subject: "Hi", body: "Body" } })) as Promise<{ result: { isError?: boolean } }>;
    assert.notEqual((await call()).result.isError, true);
    assert.equal(calls.length, 1);
    assert.match(formatAuditLine(audits[0]), /^Connector write · Gmail · create_draft — draft d1/);
    current = { ...enabled, capabilities: [] };
    assert.equal((await call()).result.isError, true);
    assert.equal(calls.length, 1, "blocked call never reached the API");
  });

  it("refuses tools of connectors the task didn't select", async () => {
    const { api } = fakeApi();
    const server = buildConnectorMcpServer([gmail()], { apiFor: () => api, audit: () => {} });
    const res = (await server.handle(rpc("tools/call", { name: "notion_search", arguments: {} }))) as { result: { isError?: boolean; content: { text: string }[] } };
    assert.equal(res.result.isError, true);
    assert.match(res.result.content[0].text, /isn't connected for this task/);
  });

  it("logs read calls with a short summary and redacts tokens from errors", async () => {
    const audits: AuditEntry[] = [];
    const { api } = fakeApi(() => {
      throw new Error("HTTP 500: upstream said Bearer ya29.abcdef access_token=zzz");
    });
    const server = buildConnectorMcpServer([gmail()], { apiFor: () => api, audit: (e) => void audits.push(e) });
    const res = (await server.handle(rpc("tools/call", { name: "gmail_search_messages", arguments: { query: "from:news" } }))) as { result: { isError?: boolean; content: { text: string }[] } };
    assert.equal(res.result.isError, true);
    assert.ok(!res.result.content[0].text.includes("ya29"));
    assert.ok(!res.result.content[0].text.includes("zzz"));
    const line = formatAuditLine(audits[0]);
    assert.match(line, /^Connector · Gmail · search_messages failed/);
    assert.ok(!line.includes("ya29"));
    assert.equal(redactSecrets("token secret_abc123 and ntn_XYZ"), "token [redacted] and [redacted]");
  });

  it("builds a prompt that says read-only vs write and lists unavailable connectors", () => {
    const prompt = buildConnectorsPrompt(
      [gmail(), { id: "n", type: "notion", name: "Notion", accountLabel: "Acme", capabilities: ["edit_pages"], scopes: [] }],
      [{ type: "google-drive", reason: "not connected" }],
    );
    assert.match(prompt, /\*\*Gmail\*\* \(me@example\.com\): read-only/);
    assert.match(prompt, /\*\*Notion\*\* \(Acme\): read \+ write \(`notion_create_page`, `notion_update_page`\)/);
    assert.match(prompt, /Google Drive\*\*: not connected/);
    assert.match(prompt, /Never send email unless/);
    assert.equal(buildConnectorsPrompt([], []), "");
  });
});

describe("per-task connector selection", () => {
  it("normalizes stored and user input, dropping unknown types", () => {
    assert.deepEqual(normalizeConnectorSelection(["notion", "gmail", "bogus", "gmail"]), ["gmail", "notion"]);
    assert.deepEqual(normalizeConnectorSelection('["google-drive"]'), ["google-drive"]);
    assert.deepEqual(normalizeConnectorSelection("gmail, notion"), ["gmail", "notion"]);
    assert.deepEqual(normalizeConnectorSelection(null), []);
    assert.deepEqual(normalizeConnectorSelection("{not json"), []);
    assert.equal(serializeConnectors([]), null);
    assert.equal(serializeConnectors(["notion"]), '["notion"]');
  });

  it("validates API/MCP input strictly", () => {
    assert.deepEqual(parseConnectorsInput(["gmail"], true), { ok: true, value: ["gmail"] });
    assert.deepEqual(parseConnectorsInput(null), { ok: true, value: [] });
    assert.deepEqual(parseConnectorsInput([]), { ok: true, value: [] });
    const bad = parseConnectorsInput(["gmail", "slack"], true);
    assert.equal(bad.ok, false);
    assert.match(!bad.ok ? bad.message : "", /unknown connector 'slack'/);
    assert.equal(parseConnectorsInput("gmail").ok, false);
    // Switched off (CONNECTORS_ENABLED): only "none" is accepted.
    assert.equal(parseConnectorsInput(["gmail"], false).ok, false);
    assert.deepEqual(parseConnectorsInput([], false), { ok: true, value: [] });
  });

  it("an explicit choice wins over the workload default; [] means none", () => {
    assert.deepEqual(resolveTaskConnectors(["notion"], ["google-drive"]), ["notion"]);
    assert.deepEqual(resolveTaskConnectors([], ["google-drive"]), []);
    assert.deepEqual(resolveTaskConnectors(null, ["google-drive"]), []);
  });

  it("falls back to the workload default, else none (saved repos have no connector default)", () => {
    assert.deepEqual(resolveTaskConnectors(undefined, ["google-drive"]), ["google-drive"]);
    assert.deepEqual(resolveTaskConnectors(undefined, undefined), []);
  });

  it("normalizes workload defaults", () => {
    assert.deepEqual(normalizeWorkloadDefaults('{"general":["gmail","bogus"],"coding":[],"Bad Key":["notion"]}'), { general: ["gmail"] });
    assert.deepEqual(normalizeWorkloadDefaults("nope"), {});
  });

  it("mounts only the selected, connected types", () => {
    const tools = toolsForRun([gmail()]);
    assert.ok(tools.every((t) => t.connector === "gmail"));
    assert.ok(CONNECTOR_TYPE_IDS.every((id) => getConnectorType(id)));
  });
});

describe("result size caps", () => {
  it("clamps page sizes", () => {
    assert.equal(clampPageSize(undefined), 10);
    assert.equal(clampPageSize(1000), MAX_PAGE_SIZE);
    assert.equal(clampPageSize(0), 1);
    assert.equal(clampPageSize("7"), 7);
  });

  it("returns an excerpt by default and windows full content with an offset", () => {
    const text = "x".repeat(100_000);
    const excerpt = contentWindow(text);
    assert.equal(excerpt.content.length, DEFAULT_CONTENT_CHARS);
    assert.equal(excerpt.truncated, true);
    assert.match(excerpt.note!, /full: true/);
    const full = contentWindow(text, { full: true });
    assert.equal(full.content.length, MAX_CONTENT_CHARS);
    assert.equal(full.nextOffset, MAX_CONTENT_CHARS);
    const next = contentWindow(text, { full: true, offset: full.nextOffset, maxChars: 999_999 });
    assert.equal(next.offset, MAX_CONTENT_CHARS);
    assert.equal(next.content.length, MAX_CONTENT_CHARS, "maxChars can't exceed the cap");
    const small = contentWindow("short");
    assert.equal(small.truncated, false);
    assert.equal(small.nextOffset, undefined);
  });

  it("caps a whole result by cutting long strings, then long arrays", () => {
    assert.deepEqual(capResult({ a: 1 }, 100), { a: 1 });
    const big = capResult({ items: Array.from({ length: 50 }, (_, i) => ({ id: i, body: "y".repeat(5000) })) }, 20_000);
    assert.ok(JSON.stringify(big).length <= 20_500);
    assert.match((big as { _truncated: string })._truncated, /cut to fit/);
    const many = capResult({ items: Array.from({ length: 5000 }, (_, i) => ({ id: i })) }, 5_000);
    assert.ok(JSON.stringify(many).length <= 5_500);
  });

  it("gmail search asks for at most 25 messages and returns snippets, not bodies", async () => {
    const { api, calls } = fakeApi((url) => {
      if (url.endsWith("/messages")) return { messages: Array.from({ length: 25 }, (_, i) => ({ id: `m${i}`, threadId: "t" })), nextPageToken: "p2" };
      return {
        id: "m", snippet: "z".repeat(1000),
        payload: { headers: [{ name: "Subject", value: "Hi" }, { name: "From", value: "a@b.c" }] },
      };
    });
    const out = await findConnectorTool("gmail_search_messages")!.handler({ query: "x", pageSize: 500 }, { api });
    assert.equal(calls[0].req.query?.maxResults, 25);
    const result = out.result as { messages: { snippet: string; body?: unknown }[]; nextPageToken: string };
    assert.equal(result.nextPageToken, "p2");
    assert.ok(result.messages.every((m) => m.snippet.length <= 240 && m.body === undefined));
    assert.ok(JSON.stringify(out.summary).length < 100);
  });

  it("drive search defaults to 10 results and escapes the query", async () => {
    const { api, calls } = fakeApi(() => ({ files: [] }));
    await findConnectorTool("drive_search_files")!.handler({ query: "it's" }, { api });
    assert.equal(calls[0].req.query?.pageSize, 10);
    assert.match(String(calls[0].req.query?.q), /fullText contains 'it\\'s'/);
    assert.equal(driveQuote("a\\b"), "'a\\\\b'");
  });

  it("text helpers", () => {
    assert.equal(snippet("  a \n\n b  "), "a b");
    assert.equal(snippet("x".repeat(500)).length, 240);
    assert.equal(htmlToText("<p>Hi&amp;bye</p><script>x</script><a href=\"https://e.x\">link</a>"), "Hi&bye\nlink (https://e.x)");
  });
});

describe("tool helpers", () => {
  it("builds raw emails without header injection", () => {
    const raw = buildRawEmail({ to: "a@b.c", subject: "Hi\r\nBcc: evil@x.y", body: "Body" });
    const decoded = Buffer.from(raw.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    assert.ok(!/\r\nBcc: evil/.test(decoded));
    assert.match(decoded, /^To: a@b\.c\r\nSubject: Hi Bcc: evil@x\.y/);
  });

  it("prefers the text/plain body part", () => {
    const b64 = (s: string) => Buffer.from(s).toString("base64url");
    const text = messageBodyText({
      mimeType: "multipart/alternative",
      parts: [{ mimeType: "text/html", body: { data: b64("<b>html</b>") } }, { mimeType: "text/plain", body: { data: b64("plain") } }],
    });
    assert.equal(text, "plain");
  });

  it("turns plain text into Notion blocks and reads properties", () => {
    const blocks = textToBlocks("# Title\n\nPara one\nstill one\n- bullet\n1. num");
    assert.deepEqual(blocks.map((b) => b.type), ["heading_1", "paragraph", "bulleted_list_item", "numbered_list_item"]);
    assert.equal(textToBlocks("x".repeat(4500))[0].paragraph.rich_text.length, 3);
    assert.equal(propertyValue({ type: "select", select: { name: "Done" } }), "Done");
    assert.deepEqual(propertyValue({ type: "multi_select", multi_select: [{ name: "a" }, { name: "b" }] }), ["a", "b"]);
    assert.equal(propertyValue({ type: "title", title: [{ plain_text: "Hello" }] }), "Hello");
  });

  it("every write tool names a capability its connector type defines", () => {
    for (const id of CONNECTOR_TYPE_IDS) {
      const type = getConnectorType(id)!;
      for (const t of toolsForRun([{ id: "x", type: id, name: id, accountLabel: null, capabilities: type.capabilities.map((c) => c.id), scopes: type.capabilities.flatMap((c) => c.scopes) }])) {
        if (t.capability) assert.ok(type.capabilities.some((c) => c.id === t.capability), `${t.name}`);
      }
    }
    assert.ok(crypto.randomUUID());
  });
});
