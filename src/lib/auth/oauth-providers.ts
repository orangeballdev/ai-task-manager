// Pure rules for signing in through a provider (AuthProvider rows): Google, GitHub and any
// OpenID Connect issuer — the same set, and the same OpenID Connect rules, as ObiStack. No DB, no fetch; unit-tested in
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

/**
 * https, or http only for a local provider (a Keycloak/Dex next to the app while trying
 * things out): localhost, 127.0.0.1, [::1] or *.localhost — as ObiStack's checkProviderUrl.
 */
export function isAllowedIssuerUrl(value: string): boolean {
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return false;
  }
  if (u.username || u.password || u.search || u.hash) return false;
  if (u.protocol === "https:") return true;
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname) || u.hostname.endsWith(".localhost");
  return u.protocol === "http:" && local;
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
  emailClaim?: unknown;
  nameClaim?: unknown;
  requireVerifiedEmail?: unknown;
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
  /** OpenID Connect only (null otherwise): the claim with the email address; null = "email". */
  emailClaim: string | null;
  /** OpenID Connect only (null otherwise): the claim with the person's name; null = "name". */
  nameClaim: string | null;
  /** OpenID Connect only (true otherwise): refuse an address the provider doesn't say is verified. */
  requireVerifiedEmail: boolean;
  isEnabled: boolean;
}

/** A claim name: an exact key (a namespaced https://… claim works) or a dotted path. Same rule as ObiStack. */
const CLAIM_NAME = /^[A-Za-z0-9_.:/-]{1,200}$/;

/**
 * Whether a provider of this type can't sign anybody in without a client secret: GitHub
 * always asks for one on the code exchange, and so does Google for a web application
 * client. Any other OpenID Connect provider may be a public client using PKCE alone.
 */
export function requiresClientSecret(type: AuthProviderType): boolean {
  return type === "google" || type === "github";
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
  if (!secret && !existing?.hasSecret && requiresClientSecret(type)) return { ok: false, error: "Client secret is required." };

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
  let emailClaim: string | null = null;
  let nameClaim: string | null = null;
  let requireVerifiedEmail = true;
  if (type === "oidc") {
    emailClaim = input.emailClaim === undefined && existing ? existing.emailClaim : trimmed(input.emailClaim, 201) || null;
    if (emailClaim && !CLAIM_NAME.test(emailClaim)) return { ok: false, error: "The email claim is not a valid claim name." };
    nameClaim = input.nameClaim === undefined && existing ? existing.nameClaim : trimmed(input.nameClaim, 201) || null;
    if (nameClaim && !CLAIM_NAME.test(nameClaim)) return { ok: false, error: "The name claim is not a valid claim name." };
    requireVerifiedEmail = typeof input.requireVerifiedEmail === "boolean" ? input.requireVerifiedEmail : existing?.requireVerifiedEmail ?? true;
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
      emailClaim,
      nameClaim,
      requireVerifiedEmail,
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

// ---- OpenID Connect -----------------------------------------------------------------

/** Providers disagree about a trailing slash on the issuer (Google has none, Auth0 has one). */
export function sameIssuer(a: string, b: string): boolean {
  return normalizeIssuer(a) === normalizeIssuer(b);
}

export interface DiscoveryDocument {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  userinfo_endpoint?: string;
  token_endpoint_auth_methods_supported?: string[];
}

/**
 * Checks an issuer's discovery document. It must name every endpoint sign-in uses, and
 * (OpenID Connect Discovery §4.3) be for the issuer we asked about, or a document served
 * from one host could vouch for tokens issued by another. Returns an error message or the document.
 */
export function checkDiscoveryDocument(doc: Record<string, unknown>, issuer: string): { ok: true; doc: DiscoveryDocument } | { ok: false; error: string } {
  for (const field of ["issuer", "authorization_endpoint", "token_endpoint", "jwks_uri"] as const) {
    if (typeof doc[field] !== "string" || !doc[field]) return { ok: false, error: `the issuer's discovery document has no ${field}` };
  }
  if (!sameIssuer(doc.issuer as string, issuer)) {
    return { ok: false, error: `the discovery document is for ${String(doc.issuer)}, not the configured issuer` };
  }
  const methods = doc.token_endpoint_auth_methods_supported;
  return {
    ok: true,
    doc: {
      issuer: doc.issuer as string,
      authorization_endpoint: doc.authorization_endpoint as string,
      token_endpoint: doc.token_endpoint as string,
      jwks_uri: doc.jwks_uri as string,
      userinfo_endpoint: typeof doc.userinfo_endpoint === "string" && doc.userinfo_endpoint ? doc.userinfo_endpoint : undefined,
      token_endpoint_auth_methods_supported: Array.isArray(methods) ? methods.filter((m): m is string => typeof m === "string") : undefined,
    },
  };
}

/**
 * How the client authenticates to the token endpoint: HTTP Basic (the OAuth default)
 * unless the issuer says it only takes the secret in the form body. A public client
 * (no secret) just sends its client_id in the body.
 */
export function tokenEndpointAuthMethod(supported: string[] | undefined, hasSecret: boolean): "client_secret_basic" | "client_secret_post" | "none" {
  if (!hasSecret) return "none";
  return supported && !supported.includes("client_secret_basic") && supported.includes("client_secret_post")
    ? "client_secret_post"
    : "client_secret_basic";
}

/** email_verified arrives as a boolean, or as "true" from some providers (e.g. older Entra ID / Cognito). */
export function claimTrue(v: unknown): boolean {
  return v === true || v === "true";
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Who signed in, from an OpenID Connect provider's verified claims (the ID token, plus
 * UserInfo when the token had no email). The email and name come from the configured
 * claims; with requireVerifiedEmail off the provider's address is trusted as verified.
 */
export function oidcProfileFromClaims(
  claims: Record<string, unknown>,
  config: { emailClaim?: string | null; nameClaim?: string | null; requireVerifiedEmail?: boolean | null },
  read: (claims: Record<string, unknown>, name: string) => unknown,
): ProviderProfile {
  const rawEmail = read(claims, config.emailClaim || "email");
  const email = typeof rawEmail === "string" ? rawEmail.trim() : "";
  const validEmail = !!email && email.length <= 320 && EMAIL.test(email);
  const rawName = read(claims, config.nameClaim || "name");
  const name = typeof rawName === "string" && rawName.trim() && rawName.trim().length <= 200 ? rawName.trim() : null;
  return {
    subject: String(claims.sub ?? ""),
    email: validEmail ? normalizeEmail(email) : "",
    emailVerified: validEmail && (config.requireVerifiedEmail === false || claimTrue(claims.email_verified)),
    name,
  };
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
