// Pure rules for signing in through a provider (AuthProvider rows): Google, GitHub and any
// OpenID Connect issuer — the same set ObiStack offers. No DB, no fetch; unit-tested in
// src/lib/__tests__/oauth-providers.test.ts. The I/O lives in oauth-runtime.ts and the
// routes under /api/auth/providers/[id]/{start,callback} and /api/auth/sign-in-providers.
import { createHash, randomBytes } from "crypto";
import { normalizeEmail } from "./policy";

export const AUTH_PROVIDER_TYPES = ["google", "github", "oidc"] as const;
export type AuthProviderType = (typeof AUTH_PROVIDER_TYPES)[number];

/** Cookie holding the AuthChallenge id of a provider sign-in in progress. */
export const OAUTH_STATE_COOKIE = "tm_oauth";
/** A provider sign-in must come back within 10 minutes. */
export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

export const GOOGLE_ISSUER = "https://accounts.google.com";

export const PROVIDER_TYPE_LABELS: Record<AuthProviderType, string> = {
  google: "Google",
  github: "GitHub",
  oidc: "OpenID Connect",
};

export function isAuthProviderType(v: unknown): v is AuthProviderType {
  return typeof v === "string" && (AUTH_PROVIDER_TYPES as readonly string[]).includes(v);
}

export function defaultScopes(type: AuthProviderType): string {
  return type === "github" ? "read:user user:email" : "openid email profile";
}

/** Scopes to request: the configured ones (always including "openid" for OIDC types), else the defaults. */
export function effectiveScopes(type: AuthProviderType, configured: string | null | undefined): string {
  const list = (configured ?? "").split(/[\s,]+/).filter(Boolean);
  if (list.length === 0) return defaultScopes(type);
  if (type !== "github" && !list.includes("openid")) list.unshift("openid");
  return [...new Set(list)].join(" ");
}

/** The logo the sign-in screen shows, like ObiStack's login-options `brand`. */
export function providerBrand(type: string): "google" | "github" | null {
  return type === "google" || type === "github" ? type : null;
}

export interface GitHubEndpoints {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  apiBase: string;
}

/** github.com, or GitHub Enterprise Server when `baseUrl` is set (its web address). */
export function githubEndpoints(baseUrl?: string | null): GitHubEndpoints {
  const base = baseUrl?.trim().replace(/\/+$/, "");
  if (!base || /^https:\/\/(www\.)?github\.com$/i.test(base)) {
    return {
      authorizationEndpoint: "https://github.com/login/oauth/authorize",
      tokenEndpoint: "https://github.com/login/oauth/access_token",
      apiBase: "https://api.github.com",
    };
  }
  return {
    authorizationEndpoint: `${base}/login/oauth/authorize`,
    tokenEndpoint: `${base}/login/oauth/access_token`,
    apiBase: `${base}/api/v3`,
  };
}

/** https, or http only for localhost (a local Keycloak/Dex while trying things out). */
export function isAllowedIssuerUrl(value: string): boolean {
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return false;
  }
  if (u.username || u.password || u.search || u.hash) return false;
  if (u.protocol === "https:") return true;
  return u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1");
}

export function normalizeIssuer(value: string): string {
  return value.trim().replace(/\/+$/, "");
}

export interface ProviderInput {
  type?: unknown;
  name?: unknown;
  clientId?: unknown;
  clientSecret?: unknown;
  issuer?: unknown;
  scopes?: unknown;
  allowSignUp?: unknown;
  allowedDomains?: unknown;
  isEnabled?: unknown;
}

export interface ProviderData {
  type: AuthProviderType;
  name: string;
  clientId: string;
  clientSecret?: string;
  issuer: string | null;
  scopes: string | null;
  allowSignUp: boolean;
  allowedDomains: string | null;
  isEnabled: boolean;
}

const trimmed = (v: unknown, max = 500): string => (typeof v === "string" ? v.trim().slice(0, max) : "");

/**
 * Validates a provider from Settings → Security. `existing` is the stored row on an
 * update: fields left out keep their value, and a blank secret keeps the stored one.
 */
export function validateProviderInput(
  input: ProviderInput,
  existing?: Omit<ProviderData, "clientSecret"> & { hasSecret: boolean },
): { ok: true; data: ProviderData } | { ok: false; error: string } {
  const type = input.type === undefined && existing ? existing.type : input.type;
  if (!isAuthProviderType(type)) return { ok: false, error: "Choose Google, GitHub or OpenID Connect." };
  const name = input.name === undefined && existing ? existing.name : trimmed(input.name, 60) || PROVIDER_TYPE_LABELS[type];
  const clientId = input.clientId === undefined && existing ? existing.clientId : trimmed(input.clientId);
  if (!clientId) return { ok: false, error: "Client ID is required." };
  const secret = trimmed(input.clientSecret, 2000);
  if (!secret && !existing?.hasSecret) return { ok: false, error: "Client secret is required." };

  let issuer: string | null = input.issuer === undefined && existing ? existing.issuer : trimmed(input.issuer) || null;
  if (type === "google") issuer = GOOGLE_ISSUER;
  if (type === "oidc" && !issuer) return { ok: false, error: "Issuer URL is required for OpenID Connect." };
  if (issuer) {
    issuer = normalizeIssuer(issuer);
    if (!isAllowedIssuerUrl(issuer)) {
      return { ok: false, error: "The issuer must be an https:// address (http:// only for localhost), without a query string." };
    }
  }

  const scopes = input.scopes === undefined && existing ? existing.scopes : trimmed(input.scopes) || null;
  const allowSignUp = typeof input.allowSignUp === "boolean" ? input.allowSignUp : existing?.allowSignUp ?? false;
  const domainsRaw = input.allowedDomains === undefined && existing ? existing.allowedDomains : trimmed(input.allowedDomains, 1000);
  const domains = parseAllowedDomains(domainsRaw);
  if (domains.some((d) => !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d))) {
    return { ok: false, error: "Allowed domains must be plain domain names such as example.com, separated by commas." };
  }
  const isEnabled = typeof input.isEnabled === "boolean" ? input.isEnabled : existing?.isEnabled ?? true;
  return {
    ok: true,
    data: {
      type,
      name,
      clientId,
      ...(secret ? { clientSecret: secret } : {}),
      issuer: type === "github" || type === "google" || type === "oidc" ? issuer : null,
      scopes,
      allowSignUp,
      allowedDomains: domains.length ? domains.join(", ") : null,
      isEnabled,
    },
  };
}

export function parseAllowedDomains(value: string | null | undefined): string[] {
  return (value ?? "")
    .split(/[\s,;]+/)
    .map((d) => d.trim().toLowerCase().replace(/^@/, ""))
    .filter(Boolean);
}

/** Whether an email's domain may sign in through a provider with this allow-list (empty = any). */
export function emailDomainAllowed(email: string, allowedDomains: string | null | undefined): boolean {
  const domains = parseAllowedDomains(allowedDomains);
  if (domains.length === 0) return true;
  const domain = email.split("@").pop()?.toLowerCase() ?? "";
  return domains.includes(domain);
}

// ---- PKCE, state, nonce ----------------------------------------------------------

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

export function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

export interface OAuthAttempt {
  providerId: string;
  state: string;
  verifier: string;
  nonce: string;
  /** Where to land afterwards (a safeNextPath()). */
  next: string;
  /** "signin", or "link" to add the provider to the signed-in account. */
  mode: "signin" | "link";
  linkUserId?: string | null;
  redirectUri: string;
}

export function serializeAttempt(a: OAuthAttempt): string {
  return JSON.stringify(a);
}

export function parseAttempt(raw: string): OAuthAttempt | null {
  try {
    const a = JSON.parse(raw) as Partial<OAuthAttempt>;
    if (typeof a.providerId !== "string" || typeof a.state !== "string" || typeof a.verifier !== "string") return null;
    if (typeof a.nonce !== "string" || typeof a.redirectUri !== "string") return null;
    return {
      providerId: a.providerId,
      state: a.state,
      verifier: a.verifier,
      nonce: a.nonce,
      next: typeof a.next === "string" ? a.next : "/",
      mode: a.mode === "link" ? "link" : "signin",
      linkUserId: typeof a.linkUserId === "string" ? a.linkUserId : null,
      redirectUri: a.redirectUri,
    };
  } catch {
    return null;
  }
}

export function buildAuthorizationUrl(opts: {
  authorizationEndpoint: string;
  clientId: string;
  redirectUri: string;
  scope: string;
  state: string;
  codeChallenge: string;
  nonce?: string;
  /** Google: always show the account chooser, so switching accounts works. */
  prompt?: string;
}): string {
  const u = new URL(opts.authorizationEndpoint);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", opts.clientId);
  u.searchParams.set("redirect_uri", opts.redirectUri);
  u.searchParams.set("scope", opts.scope);
  u.searchParams.set("state", opts.state);
  u.searchParams.set("code_challenge", opts.codeChallenge);
  u.searchParams.set("code_challenge_method", "S256");
  if (opts.nonce) u.searchParams.set("nonce", opts.nonce);
  if (opts.prompt) u.searchParams.set("prompt", opts.prompt);
  return u.toString();
}

/**
 * The browser-facing origin of this request, so the redirect URI matches what's
 * registered at the provider even behind a TLS-terminating proxy.
 */
export function publicOrigin(headers: { get(name: string): string | null }, requestUrl: string): string {
  const url = new URL(requestUrl);
  const proto = headers.get("x-forwarded-proto")?.split(",")[0].trim() || url.protocol.replace(/:$/, "");
  const host = headers.get("x-forwarded-host")?.split(",")[0].trim() || headers.get("host") || url.host;
  return `${proto === "https" ? "https" : "http"}://${host}`;
}

export function callbackPath(providerId: string): string {
  return `/api/auth/providers/${encodeURIComponent(providerId)}/callback`;
}

// ---- ID tokens --------------------------------------------------------------------

export function decodeJwtPayload(jwt: string): Record<string, unknown> | null {
  const parts = jwt.split(".");
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return payload && typeof payload === "object" ? (payload as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Checks an ID token's claims. The token came straight from the provider's token
 * endpoint over TLS (the code flow), which OIDC Core §3.1.3.7 accepts in place of
 * checking its signature; the issuer, audience, expiry and nonce must still match.
 */
export function checkIdTokenClaims(
  claims: Record<string, unknown>,
  expected: { issuer: string; clientId: string; nonce: string; nowMs: number },
): string | null {
  if (normalizeIssuer(String(claims.iss ?? "")) !== normalizeIssuer(expected.issuer)) return "the ID token is from a different issuer";
  const aud = claims.aud;
  const audiences = Array.isArray(aud) ? aud.map(String) : [String(aud ?? "")];
  if (!audiences.includes(expected.clientId)) return "the ID token is for a different client";
  if (audiences.length > 1 && claims.azp !== undefined && claims.azp !== expected.clientId) return "the ID token is for a different client";
  const exp = Number(claims.exp);
  if (!Number.isFinite(exp) || exp * 1000 < expected.nowMs - 60_000) return "the ID token has expired";
  if (claims.nonce !== expected.nonce) return "the sign-in attempt doesn't match (nonce)";
  if (typeof claims.sub !== "string" || !claims.sub) return "the ID token has no subject";
  return null;
}

/** email_verified arrives as a boolean, or as "true" from some providers (e.g. older Entra ID / Cognito). */
export function claimTrue(v: unknown): boolean {
  return v === true || v === "true";
}

export interface ProviderProfile {
  subject: string;
  email: string;
  emailVerified: boolean;
  name: string | null;
}

// ---- What a callback does ---------------------------------------------------------

export type SignInDecision =
  | { action: "signin"; userId: string }
  | { action: "link_and_signin"; userId: string }
  | { action: "create" }
  | { action: "link"; userId: string }
  | { action: "refuse"; reason: string; message: string };

/**
 * Like ObiStack's provider sign-in: a known identity signs in; otherwise the email the
 * provider vouches for (verified only) signs in to the matching account and links it;
 * an unknown email gets an account only when the provider allows sign-up. In "link"
 * mode the identity is added to the signed-in account instead.
 */
export function decideProviderSignIn(input: {
  mode: "signin" | "link";
  linkUserId?: string | null;
  profile: ProviderProfile;
  /** The user this provider identity is already linked to, if any. */
  identityUserId: string | null;
  /** The account with the provider's email, if any. */
  emailUserId: string | null;
  allowSignUp: boolean;
  allowedDomains: string | null;
}): SignInDecision {
  const email = normalizeEmail(input.profile.email);
  if (input.mode === "link") {
    if (!input.linkUserId) return { action: "refuse", reason: "not_signed_in", message: "Sign in first, then connect the account." };
    if (input.identityUserId && input.identityUserId !== input.linkUserId) {
      return { action: "refuse", reason: "already_linked", message: "That account is already connected to a different user here." };
    }
    return { action: "link", userId: input.linkUserId };
  }
  if (email && !emailDomainAllowed(email, input.allowedDomains)) {
    return { action: "refuse", reason: "domain_not_allowed", message: `Accounts at ${email.split("@").pop()} can't sign in with this provider.` };
  }
  if (input.identityUserId) return { action: "signin", userId: input.identityUserId };
  if (!email) return { action: "refuse", reason: "no_email", message: "The provider didn't share an email address, so the account couldn't be matched." };
  if (!input.profile.emailVerified) {
    return { action: "refuse", reason: "email_unverified", message: "The provider hasn't verified that email address, so it can't be used to sign in." };
  }
  if (input.emailUserId) return { action: "link_and_signin", userId: input.emailUserId };
  if (input.allowSignUp) return { action: "create" };
  return { action: "refuse", reason: "no_account", message: `There's no account for ${email}. Ask an admin to create one, or sign up first.` };
}
