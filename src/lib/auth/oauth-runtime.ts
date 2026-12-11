// I/O half of provider sign-in (pure rules: oauth-providers.ts): OpenID Connect
// discovery, the authorization-code exchange and reading who signed in.
import {
  checkIdTokenClaims,
  claimTrue,
  decodeJwtPayload,
  githubEndpoints,
  GOOGLE_ISSUER,
  normalizeIssuer,
  type AuthProviderType,
  type ProviderProfile,
} from "./oauth-providers";
import { normalizeEmail } from "./policy";

export interface ProviderConfig {
  id: string;
  type: string;
  clientId: string;
  clientSecret: string;
  issuer: string | null;
}

export interface ResolvedEndpoints {
  kind: "oidc" | "github";
  authorizationEndpoint: string;
  tokenEndpoint: string;
  userinfoEndpoint?: string;
  issuer?: string;
  apiBase?: string;
}

const TIMEOUT_MS = 10_000;
const DISCOVERY_TTL_MS = 60 * 60 * 1000;
const discoveryCache = new Map<string, { at: number; value: ResolvedEndpoints }>();

async function fetchJson(url: string, init: RequestInit = {}): Promise<{ ok: boolean; status: number; body: Record<string, unknown> }> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  let body: Record<string, unknown> = {};
  try {
    const parsed = await res.json();
    if (parsed && typeof parsed === "object") body = parsed as Record<string, unknown>;
  } catch {
    /* not JSON */
  }
  return { ok: res.ok, status: res.status, body };
}

async function discover(issuer: string): Promise<ResolvedEndpoints> {
  const key = normalizeIssuer(issuer);
  const hit = discoveryCache.get(key);
  if (hit && Date.now() - hit.at < DISCOVERY_TTL_MS) return hit.value;
  const { ok, status, body } = await fetchJson(`${key}/.well-known/openid-configuration`);
  if (!ok) throw new Error(`OpenID discovery at ${key} failed (${status})`);
  const authorizationEndpoint = String(body.authorization_endpoint ?? "");
  const tokenEndpoint = String(body.token_endpoint ?? "");
  if (!authorizationEndpoint || !tokenEndpoint) throw new Error(`OpenID discovery at ${key} has no authorization or token endpoint`);
  const value: ResolvedEndpoints = {
    kind: "oidc",
    authorizationEndpoint,
    tokenEndpoint,
    userinfoEndpoint: typeof body.userinfo_endpoint === "string" ? body.userinfo_endpoint : undefined,
    issuer: typeof body.issuer === "string" ? body.issuer : key,
  };
  discoveryCache.set(key, { at: Date.now(), value });
  return value;
}

export async function resolveEndpoints(p: ProviderConfig): Promise<ResolvedEndpoints> {
  const type = p.type as AuthProviderType;
  if (type === "github") return { kind: "github", ...githubEndpoints(p.issuer) };
  return discover(type === "google" ? GOOGLE_ISSUER : p.issuer ?? "");
}

/** Trades the authorization code for tokens (client secret in the body, PKCE verifier). */
async function exchangeCode(p: ProviderConfig, ep: ResolvedEndpoints, code: string, verifier: string, redirectUri: string) {
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    client_id: p.clientId,
    client_secret: p.clientSecret,
    code_verifier: verifier,
  });
  const { ok, status, body } = await fetchJson(ep.tokenEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: form.toString(),
  });
  if (!ok || typeof body.error === "string") {
    const detail = typeof body.error_description === "string" ? body.error_description : typeof body.error === "string" ? body.error : `HTTP ${status}`;
    throw new Error(`the provider refused the sign-in code (${detail})`);
  }
  return body;
}

async function githubProfile(ep: ResolvedEndpoints, accessToken: string): Promise<ProviderProfile> {
  const headers = { Authorization: `Bearer ${accessToken}`, Accept: "application/vnd.github+json", "User-Agent": "ai-task-manager" };
  const user = await fetchJson(`${ep.apiBase}/user`, { headers });
  if (!user.ok) throw new Error(`GitHub didn't return the user (${user.status})`);
  const subject = String(user.body.id ?? "");
  if (!subject) throw new Error("GitHub didn't return a user id");
  // The primary, verified address; the profile email can be unset or unverified.
  const emails = await fetchJson(`${ep.apiBase}/user/emails`, { headers });
  let email = "";
  let verified = false;
  // The endpoint returns an array (fetchJson keeps it as the body).
  const rows: Array<{ email?: string; primary?: boolean; verified?: boolean }> =
    emails.ok && Array.isArray(emails.body) ? (emails.body as unknown as Array<{ email?: string; primary?: boolean; verified?: boolean }>) : [];
  const primary = rows.find((e) => e.primary && e.verified) ?? rows.find((e) => e.verified);
  if (primary?.email) {
    email = primary.email;
    verified = true;
  }
  if (!email && typeof user.body.email === "string") email = user.body.email;
  const name = typeof user.body.name === "string" && user.body.name ? user.body.name : typeof user.body.login === "string" ? user.body.login : null;
  return { subject, email: normalizeEmail(email), emailVerified: verified, name };
}

async function oidcProfile(p: ProviderConfig, ep: ResolvedEndpoints, tokens: Record<string, unknown>, nonce: string): Promise<ProviderProfile> {
  const idToken = typeof tokens.id_token === "string" ? tokens.id_token : "";
  const claims = idToken ? decodeJwtPayload(idToken) : null;
  if (!claims) throw new Error("the provider didn't return an ID token");
  const problem = checkIdTokenClaims(claims, { issuer: ep.issuer ?? p.issuer ?? "", clientId: p.clientId, nonce, nowMs: Date.now() });
  if (problem) throw new Error(problem);
  let email = typeof claims.email === "string" ? claims.email : "";
  let verified = claimTrue(claims.email_verified);
  let name = typeof claims.name === "string" ? claims.name : null;
  // Some providers (Entra ID, Okta with thin tokens) keep the email out of the ID token.
  if ((!email || !verified) && ep.userinfoEndpoint && typeof tokens.access_token === "string") {
    const info = await fetchJson(ep.userinfoEndpoint, { headers: { Authorization: `Bearer ${tokens.access_token}`, Accept: "application/json" } });
    if (info.ok && info.body.sub === claims.sub) {
      if (typeof info.body.email === "string") email = info.body.email;
      verified = verified || claimTrue(info.body.email_verified);
      if (!name && typeof info.body.name === "string") name = info.body.name;
    }
  }
  return { subject: String(claims.sub), email: normalizeEmail(email), emailVerified: verified, name };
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
    await resolveEndpoints({ id: "", clientId: "", clientSecret: "", ...p });
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}
