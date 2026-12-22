/**
 * Pure OAuth half of connectors: provider endpoints, the authorization URL, token
 * request shapes and the refresh decision. The HTTP/DB half is
 * src/lib/connectors/store.ts (token refresh) and src/lib/connectors/oauth-runtime.ts
 * (sign-in). Unit-tested in src/lib/__tests__/connectors.test.ts.
 *
 * OAuth apps are configured with env vars (which win) or the Connectors & Vault page:
 *   Google: CONNECTORS_GOOGLE_CLIENT_ID / CONNECTORS_GOOGLE_CLIENT_SECRET
 *   Notion: CONNECTORS_NOTION_CLIENT_ID / CONNECTORS_NOTION_CLIENT_SECRET
 * The redirect URI to register with the provider is `<app origin>/api/connectors/oauth/callback`.
 */
import type { ConnectorCredentials } from "./crypto";
import type { OAuthProviderId } from "./registry";
import { parseTokenResponse, OAuthTokenError, type ParsedTokens } from "../mcp-server-oauth";

export { OAuthTokenError };

export const CONNECTOR_OAUTH_CALLBACK_PATH = "/api/connectors/oauth/callback";
export const CONNECTOR_OAUTH_STATE_TTL_MS = 15 * 60 * 1000;
/** Refresh an access token this long before it expires. */
export const CONNECTOR_REFRESH_MARGIN_MS = 2 * 60 * 1000;

export interface OAuthProviderDef {
  id: OAuthProviderId;
  name: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  /** Where the user creates the OAuth app. */
  consoleUrl: string;
  envClientId: string;
  envClientSecret: string;
  settingClientId: string;
  settingClientSecret: string;
  /** Notion's token endpoint takes JSON + HTTP Basic; Google's a form body. */
  tokenFormat: "form" | "json-basic";
  pkce: boolean;
  revokeEndpoint?: string;
}

export const OAUTH_PROVIDERS: Record<OAuthProviderId, OAuthProviderDef> = {
  google: {
    id: "google",
    name: "Google",
    authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenEndpoint: "https://oauth2.googleapis.com/token",
    revokeEndpoint: "https://oauth2.googleapis.com/revoke",
    consoleUrl: "https://console.cloud.google.com/apis/credentials",
    envClientId: "CONNECTORS_GOOGLE_CLIENT_ID",
    envClientSecret: "CONNECTORS_GOOGLE_CLIENT_SECRET",
    settingClientId: "connectors_google_client_id",
    settingClientSecret: "connectors_google_client_secret",
    tokenFormat: "form",
    pkce: true,
  },
  notion: {
    id: "notion",
    name: "Notion",
    authorizationEndpoint: "https://api.notion.com/v1/oauth/authorize",
    tokenEndpoint: "https://api.notion.com/v1/oauth/token",
    consoleUrl: "https://www.notion.so/profile/integrations",
    envClientId: "CONNECTORS_NOTION_CLIENT_ID",
    envClientSecret: "CONNECTORS_NOTION_CLIENT_SECRET",
    settingClientId: "connectors_notion_client_id",
    settingClientSecret: "connectors_notion_client_secret",
    tokenFormat: "json-basic",
    pkce: false,
  },
};

/** Setting keys holding OAuth client secrets (masked by GET /api/settings). */
export const CONNECTOR_SECRET_SETTING_KEYS = Object.values(OAUTH_PROVIDERS).map((p) => p.settingClientSecret);

export interface OAuthClientConfig {
  clientId: string;
  clientSecret: string;
  /** Where each value came from, for the settings page. */
  source: "env" | "settings";
}

/** Env vars win over settings rows; a half-configured app counts as not configured. */
export function resolveOAuthClient(
  provider: OAuthProviderDef,
  env: Record<string, string | undefined>,
  settings: Record<string, string | undefined>,
): OAuthClientConfig | null {
  const envId = env[provider.envClientId]?.trim();
  const envSecret = env[provider.envClientSecret]?.trim();
  if (envId && envSecret) return { clientId: envId, clientSecret: envSecret, source: "env" };
  const id = settings[provider.settingClientId]?.trim();
  const secret = settings[provider.settingClientSecret]?.trim();
  if (id && secret) return { clientId: id, clientSecret: secret, source: "settings" };
  return null;
}

export function connectorCallbackUrl(origin: string): string {
  return `${origin.replace(/\/+$/, "")}${CONNECTOR_OAUTH_CALLBACK_PATH}`;
}

export function buildConnectorAuthorizationUrl(opts: {
  provider: OAuthProviderDef;
  clientId: string;
  redirectUri: string;
  state: string;
  scopes: string[];
  codeChallenge?: string;
  /** Google: the account to preselect when reconnecting. */
  loginHint?: string | null;
}): string {
  const u = new URL(opts.provider.authorizationEndpoint);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", opts.clientId);
  u.searchParams.set("redirect_uri", opts.redirectUri);
  u.searchParams.set("state", opts.state);
  if (opts.provider.id === "google") {
    u.searchParams.set("scope", opts.scopes.join(" "));
    // offline + consent: Google only returns a refresh token on a consent screen.
    u.searchParams.set("access_type", "offline");
    u.searchParams.set("prompt", "consent");
    u.searchParams.set("include_granted_scopes", "false");
    if (opts.loginHint) u.searchParams.set("login_hint", opts.loginHint);
  }
  if (opts.provider.id === "notion") u.searchParams.set("owner", "user");
  if (opts.provider.pkce && opts.codeChallenge) {
    u.searchParams.set("code_challenge", opts.codeChallenge);
    u.searchParams.set("code_challenge_method", "S256");
  }
  return u.toString();
}

/** Body + headers for a token endpoint request (code exchange or refresh). */
export function connectorTokenRequest(
  provider: OAuthProviderDef,
  client: { clientId: string; clientSecret: string },
  params: Record<string, string>,
): { body: string; headers: Record<string, string> } {
  if (provider.tokenFormat === "json-basic") {
    return {
      body: JSON.stringify(params),
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Basic ${Buffer.from(`${client.clientId}:${client.clientSecret}`).toString("base64")}`,
      },
    };
  }
  const body = new URLSearchParams({ ...params, client_id: client.clientId, client_secret: client.clientSecret });
  return {
    body: body.toString(),
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
  };
}

export interface ConnectorTokenResult extends ParsedTokens {
  /** Notion: the workspace the user picked. */
  workspaceName?: string;
}

export function parseConnectorTokenResponse(status: number, json: unknown, now = Date.now()): ConnectorTokenResult {
  const parsed = parseTokenResponse(status, json, now);
  const j = (json && typeof json === "object" ? json : {}) as Record<string, unknown>;
  return { ...parsed, ...(typeof j.workspace_name === "string" && j.workspace_name && { workspaceName: j.workspace_name }) };
}

/** Credentials after a token response; a refresh that returns no new refresh token keeps the old one. */
export function mergeTokens(previous: ConnectorCredentials | null, tokens: ParsedTokens): ConnectorCredentials {
  const refreshToken = tokens.refreshToken ?? previous?.refreshToken;
  return {
    accessToken: tokens.accessToken,
    ...(refreshToken && { refreshToken }),
    ...(tokens.expiresAt && { expiresAt: tokens.expiresAt.toISOString() }),
  };
}

/** Granted scopes from a token response (space-separated), else what was asked for. */
export function grantedScopes(tokens: ParsedTokens, requested: string[]): string[] {
  if (!tokens.scope) return requested;
  return [...new Set(tokens.scope.split(/\s+/).filter(Boolean))];
}

/**
 * Whether a token endpoint error means the grant is gone for good (revoked, expired
 * refresh token, password change) rather than a transient failure: the connector is
 * then marked `expired` and the user has to reconnect.
 */
export function isPermanentGrantError(err: unknown): boolean {
  return err instanceof OAuthTokenError && (err.code === "invalid_grant" || err.code === "unauthorized_client" || err.code === "invalid_client");
}

/**
 * Returns credentials that are good for at least `marginMs`, calling `refresh` when the
 * access token expires sooner (or `force` is set, e.g. after a 401). A token without an
 * expiry is used as is. Without a refresh token an expired token can't be renewed, so
 * that throws an `expired` error.
 */
export async function ensureFreshCredentials(
  creds: ConnectorCredentials,
  refresh: (refreshToken: string) => Promise<ParsedTokens>,
  opts: { marginMs?: number; now?: number; force?: boolean } = {},
): Promise<{ credentials: ConnectorCredentials; refreshed: boolean }> {
  const now = opts.now ?? Date.now();
  const margin = opts.marginMs ?? CONNECTOR_REFRESH_MARGIN_MS;
  const expiring = creds.expiresAt ? new Date(creds.expiresAt).getTime() - margin <= now : false;
  if (!opts.force && !expiring) return { credentials: creds, refreshed: false };
  if (!creds.refreshToken) {
    if (!expiring) return { credentials: creds, refreshed: false };
    throw new ConnectorExpiredError("The access token expired and there is no refresh token. Reconnect the account.");
  }
  const tokens = await refresh(creds.refreshToken);
  return { credentials: mergeTokens(creds, tokens), refreshed: true };
}

export class ConnectorExpiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConnectorExpiredError";
  }
}
