/**
 * HTTP + DB half of OAuth sign-in for external MCP servers (see
 * src/lib/mcp-server-oauth.ts for the flow and the pure helpers).
 *
 *   startOAuthSignIn()     discovery → (re)registration → authorization URL
 *   completeOAuthSignIn()  callback: code → tokens, stored on the McpServer row
 *   withOAuthHeaders()     a server config with a fresh Bearer token added,
 *                          refreshing it first when it's about to expire
 */
import { httpFetch } from "./http-fetch";
import { prisma } from "@/lib/db";
import type { McpServer } from "@/generated/prisma/client";
import { MCP_TEST_PROTOCOL_VERSION, rowAuthType, rowToConfig, type McpServerConfig } from "@/lib/mcp-servers";
import {
  MCP_OAUTH_REFRESH_MARGIN_MS,
  MCP_OAUTH_STATE_TTL_MS,
  OAuthTokenError,
  authorizationServerMetadataUrls,
  buildAuthorizationUrl,
  callbackUrl,
  chooseAuthMethod,
  generateCodeVerifier,
  generateState,
  metadataFromAuthServer,
  needsRefresh,
  parseBearerChallenge,
  parseOAuthMetadata,
  parseTokenResponse,
  pickScope,
  protectedResourceMetadataUrls,
  registrationRequest,
  tokenRequest,
  withBearer,
  type McpOAuthMetadata,
  type ParsedTokens,
} from "@/lib/mcp-server-oauth";

const FETCH_TIMEOUT_MS = 15_000;

async function fetchJson(url: string, init?: RequestInit): Promise<{ status: number; json: unknown } | null> {
  try {
    const res = await httpFetch(url, { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    const text = await res.text();
    let json: unknown = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, json };
  } catch {
    return null;
  }
}

/** First URL that answers 200 with a JSON object. */
async function firstJsonDocument(urls: string[]): Promise<Record<string, unknown> | null> {
  for (const url of urls) {
    const r = await fetchJson(url, { headers: { Accept: "application/json", "MCP-Protocol-Version": MCP_TEST_PROTOCOL_VERSION } });
    if (r && r.status === 200 && r.json && typeof r.json === "object" && !Array.isArray(r.json)) {
      return r.json as Record<string, unknown>;
    }
  }
  return null;
}

/** Ask the server without credentials, to read its `WWW-Authenticate` challenge. */
async function probeChallenge(server: McpServerConfig): Promise<Record<string, string>> {
  try {
    const init: RequestInit = server.transport === "sse"
      ? { method: "GET", headers: { Accept: "text/event-stream" } }
      : {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: MCP_TEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "ai-task-manager", version: "1.0.0" } },
          }),
        };
    const res = await httpFetch(server.url!, { ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    await res.body?.cancel().catch(() => {});
    return parseBearerChallenge(res.headers.get("www-authenticate"));
  } catch {
    return {};
  }
}

/** MCP authorization discovery for a remote server. */
export async function discoverOAuth(server: McpServerConfig): Promise<McpOAuthMetadata> {
  if (!server.url) throw new Error("The server has no URL.");
  const challenge = await probeChallenge(server);
  const prmUrls = [
    ...(challenge.resource_metadata ? [challenge.resource_metadata] : []),
    ...protectedResourceMetadataUrls(server.url),
  ];
  const prm = await firstJsonDocument(prmUrls);

  let issuer = new URL(server.url).origin;
  let resource: string | undefined;
  if (prm) {
    const servers = Array.isArray(prm.authorization_servers) ? prm.authorization_servers.filter((s) => typeof s === "string") : [];
    if (servers.length > 0) issuer = servers[0] as string;
    if (typeof prm.resource === "string" && prm.resource) resource = prm.resource;
  }
  const asDoc = await firstJsonDocument(authorizationServerMetadataUrls(issuer));
  if (!asDoc && !prm && Object.keys(challenge).length === 0) {
    throw new Error("This server doesn't advertise OAuth (no protected-resource or authorization-server metadata). Use headers instead.");
  }
  return {
    ...metadataFromAuthServer(asDoc, issuer),
    resource: resource ?? server.url,
    scope: pickScope(challenge.scope, prm?.scopes_supported),
  };
}

/** RFC 7591 dynamic client registration. */
async function registerClient(metadata: McpOAuthMetadata, redirectUri: string) {
  if (!metadata.registrationEndpoint) {
    throw new Error("The authorization server doesn't support dynamic client registration. Register an OAuth app with the provider and enter its client ID (and secret) on the server's settings.");
  }
  const r = await fetchJson(metadata.registrationEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(registrationRequest(redirectUri, metadata.scope)),
  });
  const j = (r?.json ?? {}) as Record<string, unknown>;
  if (!r || r.status < 200 || r.status >= 300 || typeof j.client_id !== "string") {
    const why = typeof j.error_description === "string" ? j.error_description : typeof j.error === "string" ? j.error : r ? `HTTP ${r.status}` : "no answer";
    throw new Error(`Client registration failed (${why}).`);
  }
  return {
    clientId: j.client_id,
    clientSecret: typeof j.client_secret === "string" && j.client_secret ? j.client_secret : null,
    authMethod: typeof j.token_endpoint_auth_method === "string" ? j.token_endpoint_auth_method : undefined,
  };
}

/**
 * Begin signing in: discover endpoints, register a client if needed, store the
 * PKCE verifier and state on the row, and return the URL to send the browser to.
 */
export async function startOAuthSignIn(id: string, origin: string): Promise<{ authorizationUrl: string }> {
  const row = await prisma.mcpServer.findUnique({ where: { id } });
  if (!row) throw new Error("Not found");
  if (rowAuthType(row) !== "oauth") throw new Error("OAuth sign-in isn't turned on for this server.");

  const redirectUri = callbackUrl(origin);
  const discovered = await discoverOAuth(rowToConfig(row));
  const previous = parseOAuthMetadata(row.oauthMetadata);

  let clientId = row.oauthClientId;
  let clientSecret = row.oauthClientSecret;
  let registeredMethod: string | undefined = previous?.tokenEndpointAuthMethod;
  if (!row.oauthClientManual) {
    // A dynamically registered client is tied to its redirect URI and authorization server.
    const stale = !clientId || previous?.redirectUri !== redirectUri || previous?.tokenEndpoint !== discovered.tokenEndpoint;
    if (stale) {
      const reg = await registerClient(discovered, redirectUri);
      clientId = reg.clientId;
      clientSecret = reg.clientSecret;
      registeredMethod = reg.authMethod;
    }
  }
  if (!clientId) throw new Error("No OAuth client ID.");

  const metadata: McpOAuthMetadata = {
    ...discovered,
    redirectUri,
    tokenEndpointAuthMethod: chooseAuthMethod(!!clientSecret, registeredMethod, discovered.authMethodsSupported),
  };
  const state = generateState();
  const codeVerifier = generateCodeVerifier();
  await prisma.mcpServer.update({
    where: { id },
    data: {
      oauthClientId: clientId,
      oauthClientSecret: clientSecret,
      oauthMetadata: JSON.stringify(metadata),
      oauthState: state,
      oauthCodeVerifier: codeVerifier,
      oauthStateExpiresAt: new Date(Date.now() + MCP_OAUTH_STATE_TTL_MS),
    },
  });
  return { authorizationUrl: buildAuthorizationUrl({ metadata, clientId, redirectUri, state, codeVerifier }) };
}

async function requestTokens(row: McpServer, metadata: McpOAuthMetadata, params: Record<string, string>): Promise<ParsedTokens> {
  const { body, headers } = tokenRequest({
    params,
    clientId: row.oauthClientId!,
    clientSecret: row.oauthClientSecret,
    authMethod: metadata.tokenEndpointAuthMethod ?? "none",
    resource: metadata.resource,
  });
  const r = await fetchJson(metadata.tokenEndpoint, { method: "POST", headers, body });
  if (!r) throw new OAuthTokenError("Couldn't reach the token endpoint.");
  return parseTokenResponse(r.status, r.json);
}

function tokenData(tokens: ParsedTokens, metadata: McpOAuthMetadata, keepRefresh: string | null) {
  return {
    oauthAccessToken: tokens.accessToken,
    oauthRefreshToken: tokens.refreshToken ?? keepRefresh,
    oauthExpiresAt: tokens.expiresAt ?? null,
    oauthMetadata: JSON.stringify({ ...metadata, grantedScope: tokens.scope ?? metadata.grantedScope }),
  };
}

/** The OAuth callback: exchange the code for tokens. Returns the server's name. */
export async function completeOAuthSignIn(state: string, code: string): Promise<{ id: string; name: string }> {
  const row = await prisma.mcpServer.findUnique({ where: { oauthState: state } });
  if (!row || !row.oauthCodeVerifier || !row.oauthStateExpiresAt || row.oauthStateExpiresAt.getTime() < Date.now()) {
    throw new Error("This sign-in link has expired or was already used. Start the sign-in again.");
  }
  const metadata = parseOAuthMetadata(row.oauthMetadata);
  if (!metadata?.redirectUri || !row.oauthClientId) throw new Error("The sign-in wasn't started properly. Start it again.");
  // Single use, whatever happens next.
  await prisma.mcpServer.update({ where: { id: row.id }, data: { oauthState: null, oauthCodeVerifier: null, oauthStateExpiresAt: null } });

  const tokens = await requestTokens(row, metadata, {
    grant_type: "authorization_code",
    code,
    redirect_uri: metadata.redirectUri,
    code_verifier: row.oauthCodeVerifier,
  });
  await prisma.mcpServer.update({
    where: { id: row.id },
    data: {
      ...tokenData(tokens, metadata, null),
      oauthConnectedAt: new Date(),
      lastTestStatus: null,
      lastTestMessage: null,
      lastTestedAt: null,
    },
  });
  return { id: row.id, name: row.name };
}

/** Forget the tokens (the client registration and discovered endpoints are kept). */
export async function disconnectOAuth(id: string): Promise<void> {
  await prisma.mcpServer.update({
    where: { id },
    data: { oauthAccessToken: null, oauthRefreshToken: null, oauthExpiresAt: null, oauthConnectedAt: null },
  });
}

// One refresh per server at a time in this process; refresh tokens are often single-use.
const inflight = new Map<string, Promise<string>>();

async function refresh(row: McpServer): Promise<string> {
  const metadata = parseOAuthMetadata(row.oauthMetadata);
  if (!metadata || !row.oauthRefreshToken || !row.oauthClientId) {
    throw new Error("The sign-in has expired and can't be refreshed. Sign in again on Settings → MCP Servers.");
  }
  try {
    const tokens = await requestTokens(row, metadata, { grant_type: "refresh_token", refresh_token: row.oauthRefreshToken });
    // Only store if nobody else (the worker vs the app) refreshed in the meantime.
    const { count } = await prisma.mcpServer.updateMany({
      where: { id: row.id, oauthRefreshToken: row.oauthRefreshToken },
      data: tokenData(tokens, metadata, row.oauthRefreshToken),
    });
    if (count === 0) {
      const latest = await prisma.mcpServer.findUnique({ where: { id: row.id } });
      if (latest?.oauthAccessToken) return latest.oauthAccessToken;
    }
    return tokens.accessToken;
  } catch (err) {
    // Another process may have rotated the refresh token first: use its result.
    const latest = await prisma.mcpServer.findUnique({ where: { id: row.id } });
    if (latest?.oauthAccessToken && latest.oauthRefreshToken !== row.oauthRefreshToken) return latest.oauthAccessToken;
    if (err instanceof OAuthTokenError && err.code === "invalid_grant") {
      await disconnectOAuth(row.id);
      throw new Error("The sign-in was revoked or has expired. Sign in again on Settings → MCP Servers.");
    }
    throw err;
  }
}

/** A valid access token for an OAuth server, refreshed when it expires within `marginMs`. */
export async function getOAuthAccessToken(row: McpServer, marginMs = MCP_OAUTH_REFRESH_MARGIN_MS): Promise<string> {
  if (!row.oauthAccessToken) throw new Error("Not signed in. Sign in on Settings → MCP Servers.");
  if (!needsRefresh(row.oauthExpiresAt, marginMs)) return row.oauthAccessToken;
  if (!row.oauthRefreshToken) {
    // No way to renew; use it while it's still valid at all.
    if (!needsRefresh(row.oauthExpiresAt, 0)) return row.oauthAccessToken;
    throw new Error("The sign-in has expired. Sign in again on Settings → MCP Servers.");
  }
  let p = inflight.get(row.id);
  if (!p) {
    p = refresh(row).finally(() => inflight.delete(row.id));
    inflight.set(row.id, p);
  }
  return p;
}

/**
 * The server config an agent (or the connection test) should use: for OAuth
 * servers, its headers plus a fresh Bearer token. Throws when it isn't signed in.
 */
export async function configWithAuth(row: McpServer, marginMs?: number): Promise<McpServerConfig> {
  const cfg = rowToConfig(row);
  if (rowAuthType(row) !== "oauth") return cfg;
  const token = await getOAuthAccessToken(row, marginMs);
  return { ...cfg, headers: withBearer(cfg.headers, token) };
}
