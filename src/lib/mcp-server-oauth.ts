/**
 * OAuth sign-in for *external* MCP servers (Settings → MCP Servers), the client
 * side of the MCP authorization spec. Not to be confused with src/lib/mcp/oauth.ts,
 * which is the authorization server for the task manager's own /api/mcp endpoint.
 *
 * Remote servers such as Notion (https://mcp.notion.com/mcp) take no API key: the
 * user signs in in a browser and the client gets an access token. Agents run
 * headless and can't do that, so the app does it once, on the user's behalf:
 *
 *   1. Discovery: the server's 401 names its protected-resource metadata
 *      (`WWW-Authenticate: Bearer resource_metadata="…"`, RFC 9728), falling back
 *      to the well-known URLs; that names the authorization server, whose
 *      metadata (RFC 8414 / OpenID discovery) gives the endpoints.
 *   2. Dynamic client registration (RFC 7591), unless a client ID was entered by hand.
 *   3. Authorization code + PKCE (S256) in the user's browser, back to
 *      /api/mcp-servers/oauth/callback, with the RFC 8707 `resource` parameter.
 *   4. Tokens are stored on the McpServer row and refreshed before they expire;
 *      every run (and "Test") gets `Authorization: Bearer <token>` added to the
 *      server's headers.
 *
 * Pure helpers only (unit-tested in src/lib/__tests__/mcp-server-oauth.test.ts);
 * the HTTP and DB half is src/lib/mcp-server-oauth-runtime.ts.
 */
import { createHash, randomBytes } from "crypto";

export const MCP_AUTH_TYPES = ["none", "oauth"] as const;
export type McpAuthType = (typeof MCP_AUTH_TYPES)[number];

export function isMcpAuthType(v: unknown): v is McpAuthType {
  return typeof v === "string" && (MCP_AUTH_TYPES as readonly string[]).includes(v);
}

/** Where the authorization server sends the browser back to. */
export const MCP_OAUTH_CALLBACK_PATH = "/api/mcp-servers/oauth/callback";
/** A started sign-in must finish within this long. */
export const MCP_OAUTH_STATE_TTL_MS = 15 * 60 * 1000;
/** Refresh a token that expires within this long (tests, ad-hoc use). */
export const MCP_OAUTH_REFRESH_MARGIN_MS = 5 * 60 * 1000;
/** Task runs refresh earlier, so a token handed to an agent lasts as long as possible. */
export const MCP_OAUTH_RUN_REFRESH_MARGIN_MS = 30 * 60 * 1000;
export const MCP_OAUTH_CLIENT_NAME = "AI Task Manager";

export type TokenEndpointAuthMethod = "none" | "client_secret_post" | "client_secret_basic";

/** What discovery found, stored as JSON in McpServer.oauthMetadata. */
export interface McpOAuthMetadata {
  issuer?: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  /** RFC 8707 resource indicator sent with authorize/token requests. */
  resource?: string;
  scope?: string;
  /** Auth methods the token endpoint accepts (from its metadata), if it said. */
  authMethodsSupported?: string[];
  /** How we authenticate at the token endpoint. */
  tokenEndpointAuthMethod?: TokenEndpointAuthMethod;
  /** The redirect URI the client is registered with; a different origin means registering again. */
  redirectUri?: string;
  /** Scope the token endpoint said it granted. */
  grantedScope?: string;
}

export function parseOAuthMetadata(raw: string | null | undefined): McpOAuthMetadata | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<McpOAuthMetadata>;
    if (typeof v?.authorizationEndpoint !== "string" || typeof v.tokenEndpoint !== "string") return null;
    return v as McpOAuthMetadata;
  } catch {
    return null;
  }
}

export function callbackUrl(origin: string): string {
  return `${origin.replace(/\/+$/, "")}${MCP_OAUTH_CALLBACK_PATH}`;
}

// ---------------------------------------------------------------------------
// PKCE / state
// ---------------------------------------------------------------------------

export function generateCodeVerifier(): string {
  return randomBytes(32).toString("base64url");
}

export function codeChallengeS256(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

export function generateState(): string {
  return randomBytes(24).toString("base64url");
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

/**
 * Parse the parameters of a `Bearer` challenge, e.g.
 * `Bearer error="invalid_token", resource_metadata="https://…", scope="read write"`.
 */
export function parseBearerChallenge(header: string | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  const idx = header.search(/bearer/i);
  if (idx === -1) return out;
  const rest = header.slice(idx + "bearer".length);
  const re = /([A-Za-z0-9_-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,]+))/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(rest)) !== null) {
    const key = m[1].toLowerCase();
    if (!(key in out)) out[key] = m[2] !== undefined ? m[2].replace(/\\(.)/g, "$1") : m[3];
  }
  return out;
}

/** RFC 9728 §3.1 well-known URLs for a resource: path-suffixed first, then the root. */
export function protectedResourceMetadataUrls(serverUrl: string): string[] {
  const u = new URL(serverUrl);
  const path = u.pathname.replace(/\/+$/, "");
  const urls = [];
  if (path) urls.push(`${u.origin}/.well-known/oauth-protected-resource${path}`);
  urls.push(`${u.origin}/.well-known/oauth-protected-resource`);
  return urls;
}

/** RFC 8414 §3.1 and OpenID discovery URLs for an issuer, in the order the MCP spec gives. */
export function authorizationServerMetadataUrls(issuer: string): string[] {
  const u = new URL(issuer);
  const path = u.pathname.replace(/\/+$/, "");
  if (!path) {
    return [
      `${u.origin}/.well-known/oauth-authorization-server`,
      `${u.origin}/.well-known/openid-configuration`,
    ];
  }
  return [
    `${u.origin}/.well-known/oauth-authorization-server${path}`,
    `${u.origin}/.well-known/openid-configuration${path}`,
    `${u.origin}${path}/.well-known/openid-configuration`,
  ];
}

/**
 * Endpoints from an authorization server metadata document, or (no document at
 * all) the defaults the 2025-03-26 MCP spec told clients to fall back to.
 */
export function metadataFromAuthServer(
  doc: Record<string, unknown> | null,
  issuer: string,
): Pick<McpOAuthMetadata, "issuer" | "authorizationEndpoint" | "tokenEndpoint" | "registrationEndpoint" | "authMethodsSupported"> {
  const origin = new URL(issuer).origin;
  if (!doc) {
    return {
      issuer,
      authorizationEndpoint: `${origin}/authorize`,
      tokenEndpoint: `${origin}/token`,
      registrationEndpoint: `${origin}/register`,
    };
  }
  const str = (k: string) => (typeof doc[k] === "string" && doc[k] ? (doc[k] as string) : undefined);
  const authorizationEndpoint = str("authorization_endpoint");
  const tokenEndpoint = str("token_endpoint");
  if (!authorizationEndpoint || !tokenEndpoint) {
    throw new Error("The authorization server's metadata has no authorization_endpoint or token_endpoint.");
  }
  const methods = Array.isArray(doc.token_endpoint_auth_methods_supported)
    ? (doc.token_endpoint_auth_methods_supported as unknown[]).filter((m): m is string => typeof m === "string")
    : undefined;
  return {
    issuer: str("issuer") ?? issuer,
    authorizationEndpoint,
    tokenEndpoint,
    registrationEndpoint: str("registration_endpoint"),
    authMethodsSupported: methods,
  };
}

/** Scope to ask for: the server's challenge wins, then the resource's advertised scopes. */
export function pickScope(challengeScope: string | undefined, scopesSupported: unknown): string | undefined {
  if (challengeScope?.trim()) return challengeScope.trim();
  if (Array.isArray(scopesSupported)) {
    const s = scopesSupported.filter((x): x is string => typeof x === "string" && !!x).join(" ");
    if (s) return s;
  }
  return undefined;
}

/**
 * How to authenticate at the token endpoint: public clients send only their
 * client_id; with a secret, prefer what the server registered us with, then
 * client_secret_basic (the RFC 6749 default) unless it only lists _post.
 */
export function chooseAuthMethod(
  hasSecret: boolean,
  registered: string | undefined,
  supported: string[] | undefined,
): TokenEndpointAuthMethod {
  if (!hasSecret) return "none";
  if (registered === "client_secret_post" || registered === "client_secret_basic") return registered;
  if (supported && !supported.includes("client_secret_basic") && supported.includes("client_secret_post")) {
    return "client_secret_post";
  }
  return "client_secret_basic";
}

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

/** RFC 7591 registration request for this app as a client. */
export function registrationRequest(redirectUri: string, scope?: string) {
  return {
    client_name: MCP_OAUTH_CLIENT_NAME,
    redirect_uris: [redirectUri],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    ...(scope ? { scope } : {}),
  };
}

export function buildAuthorizationUrl(opts: {
  metadata: McpOAuthMetadata;
  clientId: string;
  redirectUri: string;
  state: string;
  codeVerifier: string;
}): string {
  const u = new URL(opts.metadata.authorizationEndpoint);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", opts.clientId);
  u.searchParams.set("redirect_uri", opts.redirectUri);
  u.searchParams.set("state", opts.state);
  u.searchParams.set("code_challenge", codeChallengeS256(opts.codeVerifier));
  u.searchParams.set("code_challenge_method", "S256");
  if (opts.metadata.scope) u.searchParams.set("scope", opts.metadata.scope);
  if (opts.metadata.resource) u.searchParams.set("resource", opts.metadata.resource);
  return u.toString();
}

/** Body + headers for a token endpoint request (code exchange or refresh). */
export function tokenRequest(opts: {
  params: Record<string, string>;
  clientId: string;
  clientSecret?: string | null;
  authMethod: TokenEndpointAuthMethod;
  resource?: string;
}): { body: URLSearchParams; headers: Record<string, string> } {
  const body = new URLSearchParams(opts.params);
  const headers: Record<string, string> = {
    "Content-Type": "application/x-www-form-urlencoded",
    Accept: "application/json",
  };
  if (opts.resource) body.set("resource", opts.resource);
  if (opts.authMethod === "client_secret_basic" && opts.clientSecret) {
    const enc = (s: string) => encodeURIComponent(s);
    headers.Authorization = `Basic ${Buffer.from(`${enc(opts.clientId)}:${enc(opts.clientSecret)}`).toString("base64")}`;
  } else {
    body.set("client_id", opts.clientId);
    if (opts.authMethod === "client_secret_post" && opts.clientSecret) body.set("client_secret", opts.clientSecret);
  }
  return { body, headers };
}

export interface ParsedTokens {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: Date;
  scope?: string;
}

/** Parse a token endpoint's success body; throws with the server's error otherwise. */
export function parseTokenResponse(status: number, json: unknown, now = Date.now()): ParsedTokens {
  const j = (json && typeof json === "object" ? json : {}) as Record<string, unknown>;
  if (status < 200 || status >= 300 || typeof j.access_token !== "string" || !j.access_token) {
    const err = typeof j.error === "string" ? j.error : `HTTP ${status}`;
    const desc = typeof j.error_description === "string" ? `: ${j.error_description}` : "";
    throw new OAuthTokenError(`Token request failed (${err}${desc})`, typeof j.error === "string" ? j.error : undefined);
  }
  if (typeof j.token_type === "string" && j.token_type.toLowerCase() !== "bearer") {
    throw new OAuthTokenError(`Unsupported token type "${j.token_type}" (only Bearer is supported)`);
  }
  const expiresIn = typeof j.expires_in === "number" ? j.expires_in : typeof j.expires_in === "string" ? Number(j.expires_in) : NaN;
  return {
    accessToken: j.access_token,
    refreshToken: typeof j.refresh_token === "string" && j.refresh_token ? j.refresh_token : undefined,
    expiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? new Date(now + expiresIn * 1000) : undefined,
    scope: typeof j.scope === "string" ? j.scope : undefined,
  };
}

export class OAuthTokenError extends Error {
  constructor(message: string, readonly code?: string) {
    super(message);
    this.name = "OAuthTokenError";
  }
}

/** Whether a stored token should be refreshed before use. No expiry = assume it's still good. */
export function needsRefresh(expiresAt: Date | string | null | undefined, marginMs: number, now = Date.now()): boolean {
  if (!expiresAt) return false;
  return new Date(expiresAt).getTime() - marginMs <= now;
}

/** Add the bearer token to a server's headers (replacing any Authorization header, whatever its case). */
export function withBearer(headers: Record<string, string>, accessToken: string): Record<string, string> {
  const out = Object.fromEntries(Object.entries(headers).filter(([k]) => k.toLowerCase() !== "authorization"));
  out.Authorization = `Bearer ${accessToken}`;
  return out;
}

/** What the API says about a server's OAuth state (never the tokens themselves). */
export interface PublicMcpOAuthState {
  connected: boolean;
  connectedAt: Date | string | null;
  expiresAt: Date | string | null;
  canRefresh: boolean;
  scope: string | null;
  clientId: string | null;
  clientManual: boolean;
  hasClientSecret: boolean;
}

/** The OAuth columns that reset when a server's URL or auth type changes. */
export const CLEARED_OAUTH_SESSION = {
  oauthMetadata: null,
  oauthAccessToken: null,
  oauthRefreshToken: null,
  oauthExpiresAt: null,
  oauthConnectedAt: null,
  oauthState: null,
  oauthCodeVerifier: null,
  oauthStateExpiresAt: null,
} as const;
