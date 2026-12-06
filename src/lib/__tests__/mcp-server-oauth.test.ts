/**
 * Unit tests for OAuth sign-in to external MCP servers (src/lib/mcp-server-oauth.ts)
 * and the OAuth bits of server validation (src/lib/mcp-servers.ts).
 *
 * Run with:
 *   npx tsx --test src/lib/__tests__/mcp-server-oauth.test.ts
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  authorizationServerMetadataUrls,
  buildAuthorizationUrl,
  callbackUrl,
  chooseAuthMethod,
  codeChallengeS256,
  metadataFromAuthServer,
  needsRefresh,
  parseBearerChallenge,
  parseTokenResponse,
  pickScope,
  protectedResourceMetadataUrls,
  tokenRequest,
  withBearer,
  OAuthTokenError,
} from "../mcp-server-oauth";
import {
  MCP_SECRET_MASK,
  oauthSessionInvalidated,
  toPublicMcpServer,
  validateMcpServerInput,
  type McpServerRow,
} from "../mcp-servers";

const row = (over: Partial<McpServerRow> = {}): McpServerRow => ({
  id: "s1",
  name: "notion",
  description: null,
  transport: "http",
  command: null,
  args: "[]",
  env: "{}",
  url: "https://mcp.notion.com/mcp",
  headers: "{}",
  enabled: true,
  authType: "oauth",
  createdAt: new Date(0),
  updatedAt: new Date(0),
  ...over,
});

describe("discovery", () => {
  it("parses Bearer challenges", () => {
    assert.deepEqual(
      parseBearerChallenge('Bearer error="invalid_token", resource_metadata="https://x/.well-known/oauth-protected-resource/mcp", scope="read write"'),
      { error: "invalid_token", resource_metadata: "https://x/.well-known/oauth-protected-resource/mcp", scope: "read write" },
    );
    assert.deepEqual(parseBearerChallenge("Bearer realm=api"), { realm: "api" });
    assert.deepEqual(parseBearerChallenge('Basic realm="x"'), {});
    assert.deepEqual(parseBearerChallenge(null), {});
  });

  it("builds well-known URLs", () => {
    assert.deepEqual(protectedResourceMetadataUrls("https://mcp.notion.com/mcp"), [
      "https://mcp.notion.com/.well-known/oauth-protected-resource/mcp",
      "https://mcp.notion.com/.well-known/oauth-protected-resource",
    ]);
    assert.deepEqual(protectedResourceMetadataUrls("https://a.example/"), ["https://a.example/.well-known/oauth-protected-resource"]);
    assert.deepEqual(authorizationServerMetadataUrls("https://auth.example"), [
      "https://auth.example/.well-known/oauth-authorization-server",
      "https://auth.example/.well-known/openid-configuration",
    ]);
    assert.deepEqual(authorizationServerMetadataUrls("https://auth.example/tenant1"), [
      "https://auth.example/.well-known/oauth-authorization-server/tenant1",
      "https://auth.example/.well-known/openid-configuration/tenant1",
      "https://auth.example/tenant1/.well-known/openid-configuration",
    ]);
  });

  it("reads authorization server metadata, with legacy defaults", () => {
    const m = metadataFromAuthServer({
      issuer: "https://mcp.notion.com",
      authorization_endpoint: "https://mcp.notion.com/authorize",
      token_endpoint: "https://mcp.notion.com/token",
      registration_endpoint: "https://mcp.notion.com/register",
      token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
    }, "https://mcp.notion.com");
    assert.equal(m.tokenEndpoint, "https://mcp.notion.com/token");
    assert.deepEqual(m.authMethodsSupported, ["none", "client_secret_post"]);
    assert.deepEqual(metadataFromAuthServer(null, "https://a.example/x"), {
      issuer: "https://a.example/x",
      authorizationEndpoint: "https://a.example/authorize",
      tokenEndpoint: "https://a.example/token",
      registrationEndpoint: "https://a.example/register",
    });
    assert.throws(() => metadataFromAuthServer({ issuer: "x" }, "https://a.example"));
  });

  it("picks a scope", () => {
    assert.equal(pickScope("files:read", ["a", "b"]), "files:read");
    assert.equal(pickScope(undefined, ["a", "b"]), "a b");
    assert.equal(pickScope(undefined, undefined), undefined);
  });
});

describe("requests", () => {
  const metadata = {
    authorizationEndpoint: "https://auth.example/authorize?x=1",
    tokenEndpoint: "https://auth.example/token",
    resource: "https://mcp.example/mcp",
    scope: "read",
  };

  it("builds the authorization URL with PKCE and resource", () => {
    const u = new URL(buildAuthorizationUrl({ metadata, clientId: "c1", redirectUri: callbackUrl("https://tm.example/"), state: "st", codeVerifier: "v" }));
    assert.equal(u.searchParams.get("x"), "1");
    assert.equal(u.searchParams.get("response_type"), "code");
    assert.equal(u.searchParams.get("client_id"), "c1");
    assert.equal(u.searchParams.get("redirect_uri"), "https://tm.example/api/mcp-servers/oauth/callback");
    assert.equal(u.searchParams.get("code_challenge"), codeChallengeS256("v"));
    assert.equal(u.searchParams.get("code_challenge_method"), "S256");
    assert.equal(u.searchParams.get("resource"), "https://mcp.example/mcp");
    assert.equal(u.searchParams.get("scope"), "read");
  });

  it("computes the RFC 7636 S256 challenge", () => {
    // Appendix B of RFC 7636.
    assert.equal(codeChallengeS256("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });

  it("authenticates token requests per method", () => {
    const pub = tokenRequest({ params: { grant_type: "refresh_token", refresh_token: "r" }, clientId: "c", authMethod: "none", resource: "https://m" });
    assert.equal(pub.body.get("client_id"), "c");
    assert.equal(pub.body.get("resource"), "https://m");
    assert.equal(pub.headers.Authorization, undefined);
    const post = tokenRequest({ params: {}, clientId: "c", clientSecret: "s", authMethod: "client_secret_post" });
    assert.equal(post.body.get("client_secret"), "s");
    const basic = tokenRequest({ params: {}, clientId: "c", clientSecret: "s", authMethod: "client_secret_basic" });
    assert.equal(basic.headers.Authorization, `Basic ${Buffer.from("c:s").toString("base64")}`);
    assert.equal(basic.body.get("client_id"), null);
  });

  it("chooses the token endpoint auth method", () => {
    assert.equal(chooseAuthMethod(false, "client_secret_basic", undefined), "none");
    assert.equal(chooseAuthMethod(true, "client_secret_post", undefined), "client_secret_post");
    assert.equal(chooseAuthMethod(true, undefined, ["client_secret_post"]), "client_secret_post");
    assert.equal(chooseAuthMethod(true, undefined, undefined), "client_secret_basic");
  });

  it("parses token responses", () => {
    const t = parseTokenResponse(200, { access_token: "a", refresh_token: "r", expires_in: 3600, token_type: "Bearer", scope: "read" }, 1000);
    assert.deepEqual(t, { accessToken: "a", refreshToken: "r", expiresAt: new Date(1000 + 3600_000), scope: "read" });
    assert.equal(parseTokenResponse(200, { access_token: "a" }).expiresAt, undefined);
    assert.throws(() => parseTokenResponse(400, { error: "invalid_grant", error_description: "expired" }),
      (e: unknown) => e instanceof OAuthTokenError && e.code === "invalid_grant" && /expired/.test(e.message));
    assert.throws(() => parseTokenResponse(200, { access_token: "a", token_type: "mac" }));
  });

  it("decides when to refresh", () => {
    assert.equal(needsRefresh(null, 1000, 0), false);
    assert.equal(needsRefresh(new Date(10_000), 1000, 5_000), false);
    assert.equal(needsRefresh(new Date(10_000), 6000, 5_000), true);
  });

  it("adds the bearer token, replacing any Authorization header", () => {
    assert.deepEqual(withBearer({ authorization: "Bearer old", "X-A": "1" }, "t"), { "X-A": "1", Authorization: "Bearer t" });
  });
});

describe("server settings", () => {
  it("accepts oauth on remote servers only", () => {
    const remote = validateMcpServerInput({ name: "notion", transport: "http", url: "https://mcp.notion.com/mcp", authType: "oauth" });
    assert.ok(remote.ok && remote.data.authType === "oauth" && remote.data.oauthClientManual === false);
    const stdio = validateMcpServerInput({ name: "x", transport: "stdio", command: "npx", authType: "oauth" });
    assert.ok(stdio.ok && stdio.data.authType === "none");
    assert.equal(validateMcpServerInput({ name: "x", transport: "http", url: "https://a", authType: "magic" }).ok, false);
  });

  it("keeps a registered client unless a manual one is entered, and masks the secret", () => {
    const dynamic = row({ oauthClientId: "dyn", oauthClientManual: false });
    const kept = validateMcpServerInput({ oauthClientId: "" }, dynamic);
    assert.ok(kept.ok && kept.data.oauthClientId === "dyn" && !kept.data.oauthClientManual);
    const manual = validateMcpServerInput({ oauthClientId: "mine", oauthClientSecret: "sec" }, dynamic);
    assert.ok(manual.ok && manual.data.oauthClientId === "mine" && manual.data.oauthClientManual && manual.data.oauthClientSecret === "sec");
    const stored = row({ oauthClientId: "mine", oauthClientSecret: "sec", oauthClientManual: true });
    const masked = validateMcpServerInput({ oauthClientId: "mine", oauthClientSecret: MCP_SECRET_MASK }, stored);
    assert.ok(masked.ok && masked.data.oauthClientSecret === "sec");
    const cleared = validateMcpServerInput({ oauthClientId: "" }, stored);
    assert.ok(cleared.ok && cleared.data.oauthClientId === null && cleared.data.oauthClientSecret === null && !cleared.data.oauthClientManual);
  });

  it("invalidates the sign-in when the server, auth type or client changes", () => {
    const before = row({ oauthClientId: "c" });
    const same = validateMcpServerInput({ description: "docs" }, before);
    assert.ok(same.ok && !oauthSessionInvalidated(before, same.data));
    const url = validateMcpServerInput({ url: "https://other.example/mcp" }, before);
    assert.ok(url.ok && oauthSessionInvalidated(before, url.data));
    const off = validateMcpServerInput({ authType: "none" }, before);
    assert.ok(off.ok && oauthSessionInvalidated(before, off.data));
  });

  it("never exposes tokens or a registered client's credentials", () => {
    const pub = toPublicMcpServer(row({
      oauthAccessToken: "secret-access",
      oauthRefreshToken: "secret-refresh",
      oauthClientId: "dyn",
      oauthClientSecret: "dyn-secret",
      oauthConnectedAt: new Date(0),
    }));
    const json = JSON.stringify(pub);
    for (const secret of ["secret-access", "secret-refresh", "dyn-secret", "\"dyn\""]) assert.equal(json.includes(secret), false, secret);
    assert.equal(pub.authType, "oauth");
    assert.equal(pub.oauth?.connected, true);
    assert.equal(pub.oauth?.canRefresh, true);
    assert.equal(toPublicMcpServer(row({ authType: "none" })).oauth, null);
  });
});
