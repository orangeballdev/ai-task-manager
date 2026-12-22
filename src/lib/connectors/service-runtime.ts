/**
 * Connector lifecycle for the app: OAuth sign-in (start + callback), capability
 * changes, the connection test and disconnecting. Used by the /api/connectors routes.
 */
import { prisma } from "@/lib/db";
import { httpFetch } from "@/lib/http-fetch";
import { codeChallengeS256, generateCodeVerifier, generateState } from "@/lib/mcp-server-oauth";
import { openCredentials } from "./crypto";
import {
  CONNECTOR_OAUTH_STATE_TTL_MS,
  OAUTH_PROVIDERS,
  buildConnectorAuthorizationUrl,
  connectorCallbackUrl,
  grantedScopes,
  mergeTokens,
} from "./oauth";
import {
  capabilitiesNeedingConsent,
  getConnectorType,
  normalizeCapabilities,
  parseScopes,
  scopesFor,
  type ConnectorRow,
  type ConnectorTypeDef,
} from "./registry";
import { redactSecrets } from "./mcp";
import { NOTION_API } from "./tools/notion";
import {
  createConnectorApi,
  getOAuthClient,
  loadConnectorKey,
  markConnectorStatus,
  ownerWhere,
  requestConnectorTokens,
  sealForStorage,
} from "./store";

export class ConnectorServiceError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
    this.name = "ConnectorServiceError";
  }
}

/**
 * Starts (or restarts, to add scopes) the OAuth sign-in for a connector type. Creates
 * the row on first connect; one connector per type and owner. Returns the URL to send
 * the browser to.
 */
export async function startConnectorSignIn(opts: {
  type: string;
  capabilities?: unknown;
  ownerUserId: string | null;
  origin: string;
}): Promise<{ url: string; connectorId: string }> {
  const type = getConnectorType(opts.type);
  if (!type) throw new ConnectorServiceError(`Unknown connector type '${opts.type}'.`);
  const provider = OAUTH_PROVIDERS[type.oauthProvider];
  const client = await getOAuthClient(type.oauthProvider);
  if (!client) {
    throw new ConnectorServiceError(
      `The ${provider.name} OAuth app isn't configured. Set ${provider.envClientId} and ${provider.envClientSecret}, or enter them under "OAuth apps" on this page.`,
    );
  }
  const existing: ConnectorRow | null = await prisma.connector.findFirst({ where: { type: type.id, ...ownerWhere(opts.ownerUserId) } });
  const capabilities = opts.capabilities === undefined && existing
    ? normalizeCapabilities(type, existing.capabilities)
    : normalizeCapabilities(type, opts.capabilities ?? []);
  const state = generateState();
  const verifier = generateCodeVerifier();
  const pending = {
    oauthState: state,
    oauthCodeVerifier: verifier,
    oauthPendingCapabilities: JSON.stringify(capabilities),
    oauthStateExpiresAt: new Date(Date.now() + CONNECTOR_OAUTH_STATE_TTL_MS),
  };
  const row = existing
    ? await prisma.connector.update({ where: { id: existing.id }, data: pending })
    : await prisma.connector.create({ data: { type: type.id, name: type.name, ownerUserId: opts.ownerUserId, status: "pending", ...pending } });
  const url = buildConnectorAuthorizationUrl({
    provider,
    clientId: client.clientId,
    redirectUri: connectorCallbackUrl(opts.origin),
    state,
    scopes: scopesFor(type, capabilities),
    codeChallenge: codeChallengeS256(verifier),
    loginHint: existing?.accountLabel,
  });
  return { url, connectorId: row.id };
}

/**
 * Finishes a sign-in: swaps the code for tokens, stores them encrypted with the
 * granted scopes, and looks up the account label. Returns the connector type for the
 * redirect message.
 */
export async function completeConnectorSignIn(opts: {
  state: string;
  code: string | null;
  error: string | null;
  ownerUserId: string | null;
  origin: string;
}): Promise<{ type: string }> {
  const row: ConnectorRow & { oauthCodeVerifier: string | null; oauthPendingCapabilities: string | null; oauthStateExpiresAt: Date | null } | null =
    await prisma.connector.findUnique({ where: { oauthState: opts.state } });
  if (!row) throw new ConnectorServiceError("This sign-in link is unknown or was already used. Start again from the Connectors & Vault page.");
  // Single use: clear the pending state whatever happens next.
  await prisma.connector.update({
    where: { id: row.id },
    data: { oauthState: null, oauthCodeVerifier: null, oauthPendingCapabilities: null, oauthStateExpiresAt: null },
  });
  if ((row.ownerUserId ?? null) !== (opts.ownerUserId ?? null)) throw new ConnectorServiceError("This sign-in was started by another account.", 403);
  if (!row.oauthStateExpiresAt || row.oauthStateExpiresAt.getTime() < Date.now()) throw new ConnectorServiceError("The sign-in took too long. Start again.");
  const type = getConnectorType(row.type);
  if (!type) throw new ConnectorServiceError(`Unknown connector type '${row.type}'.`);
  const cleanupPending = async () => {
    if (!row.credentials) await prisma.connector.delete({ where: { id: row.id } }).catch(() => {});
  };
  if (opts.error || !opts.code) {
    await cleanupPending();
    throw new ConnectorServiceError(opts.error === "access_denied" ? "Sign-in was cancelled." : `The provider returned an error: ${opts.error ?? "no code"}.`);
  }
  const provider = OAUTH_PROVIDERS[type.oauthProvider];
  let tokens;
  try {
    tokens = await requestConnectorTokens(type.oauthProvider, {
      grant_type: "authorization_code",
      code: opts.code,
      redirect_uri: connectorCallbackUrl(opts.origin),
      ...(provider.pkce && row.oauthCodeVerifier && { code_verifier: row.oauthCodeVerifier }),
    });
  } catch (err) {
    await cleanupPending();
    throw new ConnectorServiceError(`Couldn't finish signing in: ${redactSecrets(err instanceof Error ? err.message : String(err))}`);
  }
  const requested = normalizeCapabilities(type, row.oauthPendingCapabilities ?? "[]");
  const previous = row.credentials ? safeOpen(row.credentials) : null;
  const credentials = mergeTokens(previous, tokens);
  const scopes = type.oauthProvider === "google" ? grantedScopes(tokens, scopesFor(type, requested)) : [];
  // A capability whose scope was unticked on the consent screen stays off.
  const missing = capabilitiesNeedingConsent(type, requested, scopes);
  const capabilities = requested.filter((c) => !missing.includes(c));
  const accountLabel = tokens.workspaceName ?? (await fetchAccountLabel(type, credentials.accessToken).catch(() => null));
  await prisma.connector.update({
    where: { id: row.id },
    data: {
      credentials: sealForStorage(credentials),
      scopes: JSON.stringify(scopes),
      capabilities: JSON.stringify(capabilities),
      status: "connected",
      statusMessage: missing.length ? `Not granted on the consent screen: ${missing.join(", ")}. Those stay off.` : null,
      accountLabel: accountLabel ?? row.accountLabel,
      connectedAt: new Date(),
    },
  });
  return { type: type.id };
}

function safeOpen(blob: string) {
  try {
    return openCredentials(blob, loadConnectorKey());
  } catch {
    return null;
  }
}

async function fetchAccountLabel(type: ConnectorTypeDef, accessToken: string): Promise<string | null> {
  if (type.oauthProvider === "google") {
    const res = await httpFetch("https://www.googleapis.com/oauth2/v3/userinfo", { headers: { Authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(15_000) });
    const j = (await res.json().catch(() => ({}))) as { email?: string };
    return typeof j.email === "string" ? j.email : null;
  }
  return null;
}

/**
 * Turns write capabilities on or off. Turning one off applies at once (tools check on
 * every call). Turning one on that needs scopes the account hasn't granted returns
 * `needsConsent`: the caller then restarts the sign-in with those capabilities.
 */
export async function setConnectorCapabilities(row: ConnectorRow, input: unknown): Promise<{ capabilities: string[]; needsConsent: string[] }> {
  const type = getConnectorType(row.type);
  if (!type) throw new ConnectorServiceError(`Unknown connector type '${row.type}'.`);
  const wanted = normalizeCapabilities(type, input);
  const needsConsent = capabilitiesNeedingConsent(type, wanted, parseScopes(row.scopes));
  const capabilities = wanted.filter((c) => !needsConsent.includes(c));
  await prisma.connector.update({ where: { id: row.id }, data: { capabilities: JSON.stringify(capabilities) } });
  return { capabilities, needsConsent };
}

/** A cheap authenticated read per type; updates status and lastTestedAt. */
export async function testConnector(row: ConnectorRow): Promise<{ ok: boolean; message: string }> {
  const type = getConnectorType(row.type);
  if (!type) return { ok: false, message: `Unknown connector type '${row.type}'.` };
  try {
    const api = createConnectorApi(row.id, type.id);
    let message: string;
    switch (type.id) {
      case "google-calendar": {
        const r = await api.json<{ items?: unknown[] }>("https://www.googleapis.com/calendar/v3/users/me/calendarList", { query: { maxResults: 250 } });
        message = `Connected — ${r.items?.length ?? 0} calendars visible.`;
        break;
      }
      case "gmail": {
        const r = await api.json<{ emailAddress?: string; messagesTotal?: number }>("https://gmail.googleapis.com/gmail/v1/users/me/profile");
        message = `Connected as ${r.emailAddress ?? "?"} — ${r.messagesTotal ?? 0} messages.`;
        break;
      }
      case "google-drive": {
        const r = await api.json<{ user?: { emailAddress?: string } }>("https://www.googleapis.com/drive/v3/about", { query: { fields: "user(emailAddress)" } });
        message = `Connected as ${r.user?.emailAddress ?? "?"}.`;
        break;
      }
      case "notion": {
        const r = await api.json<{ bot?: { workspace_name?: string } }>(`${NOTION_API}/users/me`);
        const shared = await api.json<{ results?: unknown[] }>(`${NOTION_API}/search`, { method: "POST", body: { page_size: 100 } });
        message = `Connected to ${r.bot?.workspace_name ?? "Notion"} — ${shared.results?.length ?? 0}${(shared.results?.length ?? 0) >= 100 ? "+" : ""} pages/databases shared.`;
        break;
      }
    }
    await prisma.connector.update({ where: { id: row.id }, data: { status: "connected", statusMessage: null, lastTestedAt: new Date() } });
    return { ok: true, message };
  } catch (err) {
    const msg = redactSecrets(err instanceof Error ? err.message : String(err));
    const latest = await prisma.connector.findUnique({ where: { id: row.id }, select: { status: true } });
    if (latest?.status !== "expired") await markConnectorStatus(row.id, "error", msg);
    await prisma.connector.update({ where: { id: row.id }, data: { lastTestedAt: new Date() } }).catch(() => {});
    return { ok: false, message: msg };
  }
}

/** Revokes the token at the provider where possible (best effort) and deletes the connector. */
export async function disconnectConnector(row: ConnectorRow): Promise<void> {
  const type = getConnectorType(row.type);
  const revoke = type ? OAUTH_PROVIDERS[type.oauthProvider].revokeEndpoint : undefined;
  if (revoke && row.credentials) {
    const creds = safeOpen(row.credentials);
    const token = creds?.refreshToken ?? creds?.accessToken;
    if (token) {
      await httpFetch(revoke, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token }).toString(),
        signal: AbortSignal.timeout(10_000),
      }).catch(() => {});
    }
  }
  await prisma.connector.delete({ where: { id: row.id } });
}

