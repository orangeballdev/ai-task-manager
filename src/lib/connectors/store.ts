/**
 * DB/HTTP half of connectors: the encryption key, OAuth client config, reading and
 * writing credentials, token refresh, and the authorized API client tools use.
 * Runs in both the app (settings page, connection test) and the worker (task runs).
 * The pure halves are registry.ts, crypto.ts, oauth.ts and mcp.ts.
 */
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { prisma, getDbPath } from "@/lib/db";
import { httpFetch } from "@/lib/http-fetch";
import { deriveConnectorKey, openCredentials, sealCredentials, type ConnectorCredentials } from "./crypto";
import {
  OAUTH_PROVIDERS,
  connectorTokenRequest,
  ensureFreshCredentials,
  isPermanentGrantError,
  parseConnectorTokenResponse,
  resolveOAuthClient,
  ConnectorExpiredError,
  type OAuthClientConfig,
} from "./oauth";
import { getConnectorType, normalizeCapabilities, parseScopes, type ConnectorRow, type ConnectorTypeId, type OAuthProviderId } from "./registry";
import { redactSecrets, type RunConnector } from "./mcp";
import { NOTION_VERSION } from "./tools/notion";
import { ConnectorApiError, type ApiRequest, type ConnectorApi, type QueryParams } from "./tools/types";

// ---------------------------------------------------------------------------
// Encryption key
// ---------------------------------------------------------------------------

export const CONNECTORS_KEY_ENV = "CONNECTORS_ENCRYPTION_KEY";
let cachedKey: Buffer | null = null;

/**
 * The key credentials are encrypted with: CONNECTORS_ENCRYPTION_KEY when set, else a
 * random key kept in `connectors.key` beside the database (created on first use, 0600).
 * The app and the worker share the database's directory, so they share the key.
 */
export function loadConnectorKey(): Buffer {
  if (cachedKey) return cachedKey;
  const fromEnv = process.env[CONNECTORS_KEY_ENV]?.trim();
  if (fromEnv) return (cachedKey = deriveConnectorKey(fromEnv));
  const file = path.join(path.dirname(getDbPath()), "connectors.key");
  let material: string | null = null;
  try {
    material = fs.readFileSync(file, "utf8").trim();
  } catch {
    material = null;
  }
  if (!material) {
    const fresh = crypto.randomBytes(32).toString("hex");
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      // wx: if the other process created it first, read theirs instead.
      fs.writeFileSync(file, `${fresh}\n`, { mode: 0o600, flag: "wx" });
      material = fresh;
    } catch {
      material = fs.readFileSync(file, "utf8").trim();
    }
  }
  return (cachedKey = deriveConnectorKey(material));
}

// ---------------------------------------------------------------------------
// OAuth app config
// ---------------------------------------------------------------------------

export async function getOAuthClient(providerId: OAuthProviderId): Promise<OAuthClientConfig | null> {
  const provider = OAUTH_PROVIDERS[providerId];
  const rows = await prisma.setting.findMany({ where: { key: { in: [provider.settingClientId, provider.settingClientSecret] } } });
  const settings = Object.fromEntries(rows.map((r: { key: string; value: string }) => [r.key, r.value]));
  return resolveOAuthClient(provider, process.env, settings);
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

/** Connectors visible to an account (sign-in off: the ownerless ones). */
export function ownerWhere(ownerUserId: string | null) {
  return { ownerUserId: ownerUserId ?? null };
}

export async function listConnectorRows(ownerUserId: string | null): Promise<ConnectorRow[]> {
  return prisma.connector.findMany({ where: ownerWhere(ownerUserId), orderBy: { createdAt: "asc" } });
}

export async function findOwnedConnector(id: string, ownerUserId: string | null): Promise<ConnectorRow | null> {
  return prisma.connector.findFirst({ where: { id, ...ownerWhere(ownerUserId) } });
}

export function toRunConnector(row: ConnectorRow): RunConnector | null {
  const type = getConnectorType(row.type);
  if (!type) return null;
  return {
    id: row.id,
    type: type.id,
    name: row.name,
    accountLabel: row.accountLabel,
    capabilities: normalizeCapabilities(type, row.capabilities),
    scopes: parseScopes(row.scopes),
  };
}

export function sealForStorage(creds: ConnectorCredentials): string {
  return sealCredentials(creds, loadConnectorKey());
}

export async function markConnectorStatus(id: string, status: "connected" | "expired" | "error", message: string | null): Promise<void> {
  await prisma.connector.update({ where: { id }, data: { status, statusMessage: message ? redactSecrets(message).slice(0, 500) : null } }).catch(() => {});
}

// ---------------------------------------------------------------------------
// Tokens
// ---------------------------------------------------------------------------

/** POSTs to the provider's token endpoint. */
export async function requestConnectorTokens(providerId: OAuthProviderId, params: Record<string, string>) {
  const provider = OAUTH_PROVIDERS[providerId];
  const client = await getOAuthClient(providerId);
  if (!client) throw new ConnectorExpiredError(`The ${provider.name} OAuth app isn't configured (set it up on the Connectors & Vault page).`);
  const req = connectorTokenRequest(provider, client, params);
  const res = await httpFetch(provider.tokenEndpoint, { method: "POST", headers: req.headers, body: req.body, signal: AbortSignal.timeout(30_000) });
  const json = await res.json().catch(() => ({}));
  return parseConnectorTokenResponse(res.status, json);
}

// One refresh per connector at a time in this process (refresh tokens can be single-use).
const inflight = new Map<string, Promise<ConnectorCredentials>>();

async function refreshAndStore(row: ConnectorRow, creds: ConnectorCredentials, force: boolean): Promise<ConnectorCredentials> {
  const type = getConnectorType(row.type);
  if (!type) throw new Error(`Unknown connector type ${row.type}.`);
  try {
    const { credentials, refreshed } = await ensureFreshCredentials(
      creds,
      (refreshToken) => requestConnectorTokens(type.oauthProvider, { grant_type: "refresh_token", refresh_token: refreshToken }),
      { force },
    );
    if (!refreshed) return credentials;
    const sealed = sealForStorage(credentials);
    // Only store if nobody else (the app vs the worker) refreshed in the meantime.
    const { count } = await prisma.connector.updateMany({
      where: { id: row.id, credentials: row.credentials },
      data: { credentials: sealed, status: "connected", statusMessage: null },
    });
    if (count === 0) {
      const latest = await prisma.connector.findUnique({ where: { id: row.id } });
      if (latest?.credentials) return openCredentials(latest.credentials, loadConnectorKey());
    }
    return credentials;
  } catch (err) {
    // Another process may have rotated the token first: use its result.
    const latest = await prisma.connector.findUnique({ where: { id: row.id } });
    if (latest?.credentials && latest.credentials !== row.credentials) return openCredentials(latest.credentials, loadConnectorKey());
    if (isPermanentGrantError(err) || err instanceof ConnectorExpiredError) {
      await markConnectorStatus(row.id, "expired", `${err instanceof Error ? err.message : String(err)} Reconnect the account on the Connectors & Vault page.`);
    } else {
      await markConnectorStatus(row.id, "error", err instanceof Error ? err.message : String(err));
    }
    throw err;
  }
}

/** A usable access token for the connector, refreshed when it's about to expire (or `force`). */
export async function getConnectorAccessToken(connectorId: string, opts: { force?: boolean } = {}): Promise<string> {
  const row: ConnectorRow | null = await prisma.connector.findUnique({ where: { id: connectorId } });
  if (!row) throw new Error("The connector was removed.");
  if (!row.credentials) throw new ConnectorExpiredError("The account isn't signed in. Connect it on the Connectors & Vault page.");
  const creds = openCredentials(row.credentials, loadConnectorKey());
  const key = `${connectorId}:${opts.force ? "force" : "fresh"}`;
  let p = inflight.get(key);
  if (!p) {
    p = refreshAndStore(row, creds, Boolean(opts.force)).finally(() => inflight.delete(key));
    inflight.set(key, p);
  }
  return (await p).accessToken;
}

// ---------------------------------------------------------------------------
// Authorized API client
// ---------------------------------------------------------------------------

export function buildUrl(url: string, query?: QueryParams): string {
  if (!query) return url;
  const u = new URL(url);
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) v.forEach((item) => u.searchParams.append(k, item));
    else u.searchParams.set(k, String(v));
  }
  return u.toString();
}

/** The provider's error message from an error body (Google: error.message; Notion: message). */
export function apiErrorMessage(status: number, body: string): string {
  let detail = "";
  try {
    const j = JSON.parse(body) as { error?: { message?: string } | string; message?: string; error_description?: string };
    detail = (typeof j.error === "object" ? j.error?.message : undefined) ?? j.message ?? j.error_description ?? (typeof j.error === "string" ? j.error : "") ?? "";
  } catch {
    detail = body.slice(0, 200);
  }
  const hint = status === 401 ? " (the sign-in was rejected — reconnect the account)"
    : status === 403 ? " (the account or its granted permissions don't allow this)"
      : status === 404 ? " (not found, or not shared with this connection)"
        : status === 429 ? " (rate limited — wait and retry with fewer requests)" : "";
  return redactSecrets(`HTTP ${status}${detail ? `: ${detail}` : ""}${hint}`);
}

const API_TIMEOUT_MS = 60_000;

async function readLimited(res: Response, maxBytes: number): Promise<{ buf: Buffer; truncated: boolean }> {
  if (!res.body) return { buf: Buffer.alloc(0), truncated: false };
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value));
    size += value.byteLength;
    if (size > maxBytes) {
      truncated = true;
      await reader.cancel().catch(() => {});
      break;
    }
  }
  const buf = Buffer.concat(chunks);
  return { buf: truncated ? buf.subarray(0, maxBytes) : buf, truncated };
}

/**
 * An API client for one connector: adds the bearer token (and Notion-Version), retries
 * once with a forced refresh on 401, and turns error responses into ConnectorApiError
 * with the provider's message (never the token). Marks the connector `expired` when a
 * refreshed token is still rejected.
 */
export function createConnectorApi(connectorId: string, type: ConnectorTypeId): ConnectorApi {
  const providerId = getConnectorType(type)?.oauthProvider;
  const baseHeaders: Record<string, string> = providerId === "notion" ? { "Notion-Version": NOTION_VERSION } : {};

  async function send(url: string, init: { method: string; headers: Record<string, string>; body?: BodyInit }): Promise<Response> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await getConnectorAccessToken(connectorId, { force: attempt > 0 });
      const res = await httpFetch(url, {
        method: init.method,
        headers: { ...baseHeaders, ...init.headers, Authorization: `Bearer ${token}` },
        body: init.body,
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      });
      if (res.status !== 401 || attempt > 0) {
        if (res.status === 401) await markConnectorStatus(connectorId, "expired", "The provider rejected the sign-in. Reconnect the account.");
        return res;
      }
      await res.body?.cancel().catch(() => {});
    }
    throw new Error("unreachable");
  }

  async function check(res: Response): Promise<Response> {
    if (res.ok) return res;
    const body = await res.text().catch(() => "");
    throw new ConnectorApiError(apiErrorMessage(res.status, body), res.status);
  }

  return {
    async json<T>(url: string, req: ApiRequest = {}): Promise<T> {
      const method = req.method ?? "GET";
      const res = await check(await send(buildUrl(url, req.query), {
        method,
        headers: { Accept: "application/json", ...(req.body !== undefined && { "Content-Type": "application/json" }) },
        body: req.body !== undefined ? JSON.stringify(req.body) : undefined,
      }));
      const text = await res.text();
      return (text ? JSON.parse(text) : {}) as T;
    },
    async text(url, req = {}) {
      const res = await check(await send(buildUrl(url, req.query), { method: req.method ?? "GET", headers: {} }));
      const { buf, truncated } = await readLimited(res, req.maxBytes ?? 5 * 1024 * 1024);
      return { text: buf.toString("utf8"), contentType: res.headers.get("content-type") ?? "", truncated };
    },
    async raw<T>(url: string, req: Parameters<ConnectorApi["raw"]>[1]): Promise<T> {
      const res = await check(await send(buildUrl(url, req.query), {
        method: req.method,
        headers: { Accept: "application/json", ...req.headers },
        body: typeof req.body === "string" ? req.body : new Uint8Array(req.body),
      }));
      const text = await res.text();
      return (text ? JSON.parse(text) : {}) as T;
    },
  };
}
