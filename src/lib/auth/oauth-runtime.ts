// I/O half of provider sign-in (pure rules: oauth-providers.ts, jwt.ts): OpenID Connect
// discovery, the signing keys, the authorization-code exchange and reading who signed in.
//
// OpenID Connect works as ObiStack's API does (apps/api/src/auth/providers/protocol.ts):
//  - endpoints come from the issuer's discovery document, which must be for that issuer;
//  - the client authenticates to the token endpoint with HTTP Basic unless the issuer
//    only takes client_secret_post, and a public client (no secret) relies on PKCE;
//  - the ID token's signature is checked against the issuer's JWKS, with the discovered
//    issuer, the client id as audience (and azp), expiry and the nonce all required;
//  - UserInfo is only asked when the ID token lacks the email claim, its answer is only
//    trusted for the same subject, and the signed ID token wins where both answer;
//  - the email and name come from the configured claims, and a provider that never sends
//    email_verified can be trusted by turning off "Require a verified email".
// Provider URLs are admin-configured (an identity provider on a private network is the
// normal case), so they aren't SSRF-guarded; redirects are refused so a provider can't
// bounce a request somewhere else.
import { httpFetch } from "../http-fetch";
import {
  checkDiscoveryDocument,
  githubEndpoints,
  GOOGLE_ISSUER,
  normalizeIssuer,
  oidcProfileFromClaims,
  tokenEndpointAuthMethod,
  type AuthProviderType,
  type DiscoveryDocument,
  type ProviderProfile,
} from "./oauth-providers";
import { JwtValidationError, readClaim, verifyJwt, type Jwk, type JwtHeader } from "./jwt";
import { normalizeEmail } from "./policy";

export interface ProviderConfig {
  id: string;
  type: string;
  clientId: string;
  /** "" for a public OpenID Connect client. */
  clientSecret: string;
  issuer: string | null;
  emailClaim?: string | null;
  nameClaim?: string | null;
  requireVerifiedEmail?: boolean | null;
}

export interface ResolvedEndpoints {
  kind: "oidc" | "github";
  authorizationEndpoint: string;
  tokenEndpoint: string;
  userinfoEndpoint?: string;
  /** OIDC: the issuer exactly as the discovery document states it; ID tokens must match it. */
  issuer?: string;
  jwksUri?: string;
  tokenAuthMethods?: string[];
  apiBase?: string;
}

const TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 256 * 1024;
const MAX_JWKS_BYTES = 512 * 1024;

async function request(url: string, init: RequestInit, what: string): Promise<Response> {
  try {
    return await httpFetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (err) {
    throw new Error(`couldn't reach the provider's ${what} (${err instanceof Error ? err.message : String(err)})`);
  }
}

async function readBody(res: Response, what: string, max = MAX_RESPONSE_BYTES): Promise<string> {
  const body = await res.text();
  if (body.length > max) throw new Error(`the provider's ${what} answer was too large`);
  return body;
}

function parseObject(body: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(body);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function fetchJson(url: string, init: RequestInit, what: string): Promise<{ ok: boolean; status: number; body: unknown }> {
  const res = await request(url, init, what);
  const text = await readBody(res, what);
  let body: unknown = {};
  try {
    body = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { ok: res.ok, status: res.status, body };
}

// ---- Discovery ---------------------------------------------------------------------

const DISCOVERY_TTL_MS = 60 * 60 * 1000;
const discoveryCache = new Map<string, { at: number; doc: DiscoveryDocument }>();
const discoveryInflight = new Map<string, Promise<DiscoveryDocument>>();

async function fetchDiscovery(issuer: string): Promise<DiscoveryDocument> {
  const res = await request(`${normalizeIssuer(issuer)}/.well-known/openid-configuration`, { headers: { Accept: "application/json" } }, "discovery document");
  if (!res.ok) throw new Error(`the issuer's discovery document answered ${res.status}; check the issuer URL`);
  const body = parseObject(await readBody(res, "discovery document"));
  if (!body) throw new Error("the issuer's discovery document isn't a JSON object");
  const checked = checkDiscoveryDocument(body, issuer);
  if (!checked.ok) throw new Error(checked.error);
  return checked.doc;
}

/** Cached for an hour; concurrent misses share one fetch, and a failed refresh keeps the last good document. */
async function discover(issuer: string): Promise<DiscoveryDocument> {
  const key = normalizeIssuer(issuer);
  const hit = discoveryCache.get(key);
  if (hit && Date.now() - hit.at < DISCOVERY_TTL_MS) return hit.doc;
  const pending = discoveryInflight.get(key);
  if (pending) return pending;
  const promise = fetchDiscovery(issuer)
    .then((doc) => {
      discoveryCache.set(key, { at: Date.now(), doc });
      return doc;
    })
    .catch((err: unknown) => {
      if (hit) return hit.doc;
      throw err;
    })
    .finally(() => discoveryInflight.delete(key));
  discoveryInflight.set(key, promise);
  return promise;
}

export async function resolveEndpoints(p: Pick<ProviderConfig, "type" | "issuer">): Promise<ResolvedEndpoints> {
  const type = p.type as AuthProviderType;
  if (type === "github") return { kind: "github", ...githubEndpoints(p.issuer) };
  const doc = await discover(type === "google" ? GOOGLE_ISSUER : p.issuer ?? "");
  return {
    kind: "oidc",
    authorizationEndpoint: doc.authorization_endpoint,
    tokenEndpoint: doc.token_endpoint,
    userinfoEndpoint: doc.userinfo_endpoint,
    issuer: doc.issuer,
    jwksUri: doc.jwks_uri,
    tokenAuthMethods: doc.token_endpoint_auth_methods_supported,
  };
}

/** Forgets what was cached for an issuer, so an edited provider applies to the next sign-in. */
export function forgetProviderCaches(issuer: string | null | undefined): void {
  if (!issuer) return;
  const doc = discoveryCache.get(normalizeIssuer(issuer))?.doc;
  discoveryCache.delete(normalizeIssuer(issuer));
  if (doc) jwksCache.delete(doc.jwks_uri);
}

// ---- Signing keys (JWKS) -------------------------------------------------------------

const JWKS_TTL_MS = 60 * 60 * 1000;
/** A token naming a key we haven't seen refetches the JWKS, but at most once a minute per URL. */
const JWKS_MIN_REFRESH_MS = 60 * 1000;
const jwksCache = new Map<string, { keys: Jwk[]; fetchedAt: number }>();
const jwksInflight = new Map<string, Promise<Jwk[]>>();

async function fetchJwks(url: string): Promise<Jwk[]> {
  const res = await request(url, { headers: { Accept: "application/json" } }, "signing keys (JWKS)");
  if (!res.ok) throw new Error(`the provider's signing keys (JWKS) answered ${res.status}`);
  const body = parseObject(await readBody(res, "signing keys (JWKS)", MAX_JWKS_BYTES));
  const keys = body && Array.isArray(body.keys) ? body.keys : null;
  if (!keys) throw new Error("the provider's JWKS isn't a key set");
  return keys.filter((k): k is Jwk => !!k && typeof k === "object" && typeof (k as Jwk).kty === "string");
}

async function getKeys(url: string, kid: string | undefined): Promise<Jwk[]> {
  const hit = jwksCache.get(url);
  const now = Date.now();
  const fresh = hit && now - hit.fetchedAt < JWKS_TTL_MS;
  const unknownKid = !!hit && kid !== undefined && !hit.keys.some((k) => k.kid === kid);
  if (hit && fresh && !(unknownKid && now - hit.fetchedAt >= JWKS_MIN_REFRESH_MS)) return hit.keys;
  const pending = jwksInflight.get(url);
  if (pending) return pending;
  const promise = fetchJwks(url)
    .then((keys) => {
      jwksCache.set(url, { keys, fetchedAt: Date.now() });
      return keys;
    })
    .catch((err: unknown) => {
      // A brief outage at the key endpoint doesn't stop sign-ins with a key we know.
      if (hit) return hit.keys;
      throw err;
    })
    .finally(() => jwksInflight.delete(url));
  jwksInflight.set(url, promise);
  return promise;
}

// ---- The code exchange ---------------------------------------------------------------

/** Trades the authorization code for tokens (PKCE verifier; client auth per the issuer's discovery document). */
async function exchangeCode(p: ProviderConfig, ep: ResolvedEndpoints, code: string, verifier: string, redirectUri: string) {
  const form = new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: verifier });
  const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" };
  // GitHub only takes the secret in the body.
  const method = ep.kind === "github" ? (p.clientSecret ? "client_secret_post" : "none") : tokenEndpointAuthMethod(ep.tokenAuthMethods, !!p.clientSecret);
  if (method === "client_secret_basic") {
    // RFC 6749 §2.3.1: each half is form-encoded before joining.
    headers.Authorization = `Basic ${Buffer.from(`${encodeURIComponent(p.clientId)}:${encodeURIComponent(p.clientSecret)}`).toString("base64")}`;
  } else {
    form.set("client_id", p.clientId);
    if (method === "client_secret_post") form.set("client_secret", p.clientSecret);
  }
  const { ok, status, body: raw } = await fetchJson(ep.tokenEndpoint, { method: "POST", headers, body: form.toString() }, "token endpoint");
  const body = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  if (!ok || typeof body.error === "string") {
    // Verbatim, because "invalid_client" is what tells an admin what to fix.
    const parts = [body.error, body.error_description].filter((x): x is string => typeof x === "string");
    throw new Error(`the provider refused the sign-in code (${parts.length ? parts.join(": ") : `HTTP ${status}`})`);
  }
  return body;
}

async function githubProfile(ep: ResolvedEndpoints, accessToken: string): Promise<ProviderProfile> {
  const headers = { Authorization: `Bearer ${accessToken}`, Accept: "application/vnd.github+json", "User-Agent": "ai-task-manager" };
  const user = await fetchJson(`${ep.apiBase}/user`, { headers }, "API (/user)");
  const u = user.body && typeof user.body === "object" ? (user.body as Record<string, unknown>) : {};
  if (!user.ok) throw new Error(`GitHub didn't return the user (${user.status})`);
  const subject = String(u.id ?? "");
  if (!subject) throw new Error("GitHub didn't return a user id");
  // The primary, verified address; the profile email can be unset or unverified.
  const emails = await fetchJson(`${ep.apiBase}/user/emails`, { headers }, "API (/user/emails)");
  let email = "";
  let verified = false;
  const rows: Array<{ email?: string; primary?: boolean; verified?: boolean }> =
    emails.ok && Array.isArray(emails.body) ? (emails.body as Array<{ email?: string; primary?: boolean; verified?: boolean }>) : [];
  const primary = rows.find((e) => e.primary && e.verified) ?? rows.find((e) => e.verified);
  if (primary?.email) {
    email = primary.email;
    verified = true;
  }
  if (!email && typeof u.email === "string") email = u.email;
  const name = typeof u.name === "string" && u.name ? u.name : typeof u.login === "string" ? u.login : null;
  return { subject, email: normalizeEmail(email), emailVerified: verified, name };
}

async function oidcProfile(p: ProviderConfig, ep: ResolvedEndpoints, tokens: Record<string, unknown>, nonce: string): Promise<ProviderProfile> {
  const idToken = tokens.id_token;
  if (typeof idToken !== "string") throw new Error("the provider didn't return an ID token; check the scopes include openid");
  if (!ep.issuer || !ep.jwksUri) throw new Error("the issuer's discovery document is incomplete");

  let claims: Record<string, unknown>;
  try {
    claims = await verifyJwt(idToken, (header: JwtHeader) => getKeys(ep.jwksUri!, header.kid), {
      issuer: ep.issuer,
      audience: p.clientId,
      authorizedParty: p.clientId,
      nonce,
    });
  } catch (err) {
    if (err instanceof JwtValidationError) throw new Error(err.message.replace(/\.$/, ""));
    throw err;
  }
  const subject = typeof claims.sub === "string" ? claims.sub : "";
  if (!subject) throw new Error("the provider's ID token has no subject");

  // Many providers keep the email out of the ID token and serve it from UserInfo.
  // Its answer is only trusted for the same subject.
  const emailClaim = p.emailClaim || "email";
  if (readClaim(claims, emailClaim) === undefined && ep.userinfoEndpoint && typeof tokens.access_token === "string") {
    const info = await fetchJson(ep.userinfoEndpoint, { headers: { Authorization: `Bearer ${tokens.access_token}`, Accept: "application/json" } }, "UserInfo endpoint");
    if (!info.ok) throw new Error(`the provider's UserInfo endpoint answered ${info.status}`);
    const body = info.body && typeof info.body === "object" && !Array.isArray(info.body) ? (info.body as Record<string, unknown>) : null;
    if (!body) throw new Error("the provider's UserInfo endpoint didn't return a JSON object");
    if (body.sub !== subject) throw new Error("the UserInfo endpoint answered for a different subject than the ID token");
    // The signed ID token wins wherever both answer.
    claims = { ...body, ...claims };
  }

  const profile = oidcProfileFromClaims(claims, p, readClaim);
  if (!profile.email) throw new Error(`the provider's token has no email address in its ${emailClaim} claim`);
  return profile;
}

/** Finishes the code flow and returns who signed in. Throws with a user-readable message. */
export async function completeProviderSignIn(
  p: ProviderConfig,
  code: string,
  attempt: { verifier: string; nonce: string; redirectUri: string },
): Promise<ProviderProfile> {
  const ep = await resolveEndpoints(p);
  const tokens = await exchangeCode(p, ep, code, attempt.verifier, attempt.redirectUri);
  if (ep.kind === "github") {
    const accessToken = typeof tokens.access_token === "string" ? tokens.access_token : "";
    if (!accessToken) throw new Error("GitHub didn't return an access token");
    return githubProfile(ep, accessToken);
  }
  return oidcProfile(p, ep, tokens, attempt.nonce);
}

/** Whether the provider can be reached (Settings → Security "Test"). Returns an error message or null. */
export async function checkProviderReachable(p: Pick<ProviderConfig, "type" | "issuer">): Promise<string | null> {
  try {
    const ep = await resolveEndpoints(p);
    if (ep.kind === "oidc" && ep.jwksUri) await getKeys(ep.jwksUri, undefined);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}
