import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildAuthorizationUrl,
  checkDiscoveryDocument,
  decideProviderSignIn,
  effectiveScopes,
  emailDomainAllowed,
  githubEndpoints,
  GOOGLE_ISSUER,
  parseAttempt,
  pkceChallenge,
  providerBrand,
  oidcProfileFromClaims,
  publicOrigin,
  serializeAttempt,
  tokenEndpointAuthMethod,
  validateProviderInput,
} from "../auth/oauth-providers";
import { readClaim } from "../auth/jwt";
import { checkIdentityRemoval, checkPasskeyRemoval, isPublicPath } from "../auth/policy";

test("validateProviderInput: per-type rules", () => {
  const g = validateProviderInput({ type: "google", clientId: "id", clientSecret: "s" });
  assert.ok(g.ok);
  assert.equal(g.ok && g.data.issuer, GOOGLE_ISSUER);
  assert.equal(g.ok && g.data.name, "Google");
  assert.equal(g.ok && g.data.allowSignUp, false);

  const gh = validateProviderInput({ type: "github", clientId: "id", clientSecret: "s" });
  assert.ok(gh.ok);
  assert.equal(gh.ok && gh.data.issuer, null);

  assert.match((validateProviderInput({ type: "oidc", clientId: "id", clientSecret: "s" }) as { error: string }).error, /Issuer/);
  assert.match((validateProviderInput({ type: "oidc", clientId: "id", clientSecret: "s", issuer: "http://idp.example.com" }) as { error: string }).error, /https/);
  const o = validateProviderInput({ type: "oidc", name: "Okta", clientId: "id", clientSecret: "s", issuer: "https://acme.okta.com/oauth2/default/", allowedDomains: "Acme.com, @acme.org" });
  assert.ok(o.ok);
  assert.equal(o.ok && o.data.issuer, "https://acme.okta.com/oauth2/default");
  assert.equal(o.ok && o.data.allowedDomains, "acme.com, acme.org");
  assert.ok(validateProviderInput({ type: "oidc", clientId: "id", clientSecret: "s", issuer: "http://localhost:8080/realms/x" }).ok);

  assert.match((validateProviderInput({ type: "saml" }) as { error: string }).error, /Google, GitHub or OpenID Connect/);
  assert.match((validateProviderInput({ type: "google", clientId: "id" }) as { error: string }).error, /secret/);
  assert.match((validateProviderInput({ type: "google", clientId: "id", clientSecret: "s", allowedDomains: "not a domain!" }) as { error: string }).error, /domain/);
});

test("validateProviderInput: updates keep unspecified fields and the stored secret", () => {
  const existing = {
    type: "oidc" as const, name: "Okta", clientId: "id", issuer: "https://idp.example.com", scopes: null,
    allowSignUp: true, allowedDomains: "acme.com", emailClaim: "upn", nameClaim: null, requireVerifiedEmail: false,
    isEnabled: true, hasSecret: true,
  };
  const r = validateProviderInput({ isEnabled: false }, existing);
  assert.ok(r.ok);
  if (r.ok) {
    assert.equal(r.data.isEnabled, false);
    assert.equal(r.data.allowSignUp, true);
    assert.equal(r.data.issuer, "https://idp.example.com");
    assert.equal(r.data.emailClaim, "upn");
    assert.equal(r.data.requireVerifiedEmail, false);
    assert.equal("clientSecret" in r.data, false);
  }
});

test("scopes, brands and GitHub endpoints", () => {
  assert.equal(effectiveScopes("google", null), "openid email profile");
  assert.equal(effectiveScopes("oidc", "email groups"), "openid email groups");
  assert.equal(effectiveScopes("github", ""), "read:user user:email");
  assert.equal(providerBrand("google"), "google");
  assert.equal(providerBrand("oidc"), null);
  assert.equal(githubEndpoints(null).tokenEndpoint, "https://github.com/login/oauth/access_token");
  assert.equal(githubEndpoints("https://github.acme.com/").apiBase, "https://github.acme.com/api/v3");
});

test("buildAuthorizationUrl: code flow with PKCE S256", () => {
  const url = new URL(buildAuthorizationUrl({
    authorizationEndpoint: "https://idp.example.com/authorize?tenant=1",
    clientId: "cid",
    redirectUri: "https://tasks.example.com/api/auth/providers/p1/callback",
    scope: "openid email",
    state: "st",
    codeChallenge: pkceChallenge("verifier"),
    nonce: "n",
  }));
  assert.equal(url.searchParams.get("tenant"), "1");
  assert.equal(url.searchParams.get("response_type"), "code");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  // RFC 7636 appendix B
  assert.equal(pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  assert.equal(url.searchParams.get("nonce"), "n");
});

test("publicOrigin honours the proxy's forwarded headers", () => {
  const h = (m: Record<string, string>) => ({ get: (k: string) => m[k.toLowerCase()] ?? null });
  assert.equal(publicOrigin(h({}), "http://0.0.0.0:3000/x"), "http://0.0.0.0:3000");
  assert.equal(publicOrigin(h({ host: "tasks.local:3000" }), "http://0.0.0.0:3000/x"), "http://tasks.local:3000");
  assert.equal(publicOrigin(h({ "x-forwarded-proto": "https", "x-forwarded-host": "tasks.example.com" }), "http://0.0.0.0:3000/x"), "https://tasks.example.com");
});

test("attempts round-trip and junk is rejected", () => {
  const a = { providerId: "p", state: "s", verifier: "v", nonce: "n", next: "/tasks", mode: "link" as const, linkUserId: "u", redirectUri: "https://x/cb" };
  assert.deepEqual(parseAttempt(serializeAttempt(a)), a);
  assert.equal(parseAttempt("{"), null);
  assert.equal(parseAttempt('{"providerId":"p"}'), null);
});

test("checkDiscoveryDocument: complete and for the configured issuer", () => {
  const doc = {
    issuer: "https://idp.example.com/",
    authorization_endpoint: "https://idp.example.com/authorize",
    token_endpoint: "https://idp.example.com/token",
    jwks_uri: "https://idp.example.com/jwks",
    token_endpoint_auth_methods_supported: ["client_secret_post"],
  };
  const ok = checkDiscoveryDocument(doc, "https://idp.example.com");
  assert.ok(ok.ok);
  // The issuer is kept exactly as the document states it, for the ID token check.
  assert.equal(ok.ok && ok.doc.issuer, "https://idp.example.com/");
  assert.match((checkDiscoveryDocument({ ...doc, jwks_uri: undefined }, "https://idp.example.com") as { error: string }).error, /jwks_uri/);
  assert.match((checkDiscoveryDocument({ ...doc, issuer: "https://evil.example.com" }, "https://idp.example.com") as { error: string }).error, /not the configured issuer/);
});

test("tokenEndpointAuthMethod: Basic unless the issuer only takes the secret in the body", () => {
  assert.equal(tokenEndpointAuthMethod(undefined, true), "client_secret_basic");
  assert.equal(tokenEndpointAuthMethod(["client_secret_basic", "client_secret_post"], true), "client_secret_basic");
  assert.equal(tokenEndpointAuthMethod(["client_secret_post"], true), "client_secret_post");
  assert.equal(tokenEndpointAuthMethod(["private_key_jwt"], true), "client_secret_basic");
  assert.equal(tokenEndpointAuthMethod(["client_secret_post"], false), "none");
});

test("oidcProfileFromClaims: configured claims and the verified-email switch", () => {
  const claims = { sub: "s1", email: " Ada@Acme.com ", name: "Ada", user: { mail: "ada@corp.example", display: "Ada L" }, "https://acme.com/email": "a@acme.com" };
  const p = oidcProfileFromClaims({ ...claims, email_verified: "true" }, {}, readClaim);
  assert.deepEqual(p, { subject: "s1", email: "ada@acme.com", emailVerified: true, name: "Ada" });
  // No email_verified: unverified unless the provider is trusted.
  assert.equal(oidcProfileFromClaims(claims, {}, readClaim).emailVerified, false);
  assert.equal(oidcProfileFromClaims(claims, { requireVerifiedEmail: false }, readClaim).emailVerified, true);
  // A dotted path and a namespaced claim.
  const nested = oidcProfileFromClaims(claims, { emailClaim: "user.mail", nameClaim: "user.display", requireVerifiedEmail: false }, readClaim);
  assert.equal(nested.email, "ada@corp.example");
  assert.equal(nested.name, "Ada L");
  assert.equal(oidcProfileFromClaims(claims, { emailClaim: "https://acme.com/email" }, readClaim).email, "a@acme.com");
  // Not an address: no email, and never verified.
  const bad = oidcProfileFromClaims({ sub: "s1", email: "nope", email_verified: true }, {}, readClaim);
  assert.equal(bad.email, "");
  assert.equal(bad.emailVerified, false);
});

test("validateProviderInput: OIDC claims, verified-email switch and public clients", () => {
  const pub = validateProviderInput({ type: "oidc", clientId: "id", issuer: "https://idp.example.com", emailClaim: "upn", nameClaim: "given_name", requireVerifiedEmail: false });
  assert.ok(pub.ok);
  if (pub.ok) {
    assert.equal("clientSecret" in pub.data, false);
    assert.equal(pub.data.emailClaim, "upn");
    assert.equal(pub.data.nameClaim, "given_name");
    assert.equal(pub.data.requireVerifiedEmail, false);
  }
  assert.match((validateProviderInput({ type: "oidc", clientId: "id", issuer: "https://idp.example.com", emailClaim: "bad claim!" }) as { error: string }).error, /email claim/);
  // Only OpenID Connect providers keep claim settings.
  const g = validateProviderInput({ type: "google", clientId: "id", clientSecret: "s", emailClaim: "upn", requireVerifiedEmail: false });
  assert.ok(g.ok && g.data.emailClaim === null && g.data.requireVerifiedEmail === true);
  assert.ok(validateProviderInput({ type: "oidc", clientId: "id", issuer: "http://keycloak.localhost:8080/realms/x" }).ok);
  assert.ok(validateProviderInput({ type: "oidc", clientId: "id", issuer: "http://[::1]:8080" }).ok);
});

const profile = { subject: "sub-1", email: "ada@acme.com", emailVerified: true, name: "Ada" };
const base = { mode: "signin" as const, profile, identityUserId: null, emailUserId: null, allowSignUp: false, allowedDomains: null };

test("decideProviderSignIn: known identity, verified email match, sign-up, refusals", () => {
  assert.deepEqual(decideProviderSignIn({ ...base, identityUserId: "u1" }), { action: "signin", userId: "u1" });
  assert.deepEqual(decideProviderSignIn({ ...base, emailUserId: "u2" }), { action: "link_and_signin", userId: "u2" });
  assert.equal(decideProviderSignIn({ ...base, emailUserId: "u2", profile: { ...profile, emailVerified: false } }).action, "refuse");
  assert.deepEqual(decideProviderSignIn({ ...base, allowSignUp: true }), { action: "create" });
  const none = decideProviderSignIn(base);
  assert.equal(none.action === "refuse" && none.reason, "no_account");
  const domain = decideProviderSignIn({ ...base, identityUserId: "u1", allowedDomains: "example.com" });
  assert.equal(domain.action === "refuse" && domain.reason, "domain_not_allowed");
  const noEmail = decideProviderSignIn({ ...base, profile: { ...profile, email: "" } });
  assert.equal(noEmail.action === "refuse" && noEmail.reason, "no_email");
});

test("decideProviderSignIn: linking to the signed-in account", () => {
  assert.deepEqual(decideProviderSignIn({ ...base, mode: "link", linkUserId: "me" }), { action: "link", userId: "me" });
  assert.deepEqual(decideProviderSignIn({ ...base, mode: "link", linkUserId: "me", identityUserId: "me" }), { action: "link", userId: "me" });
  const taken = decideProviderSignIn({ ...base, mode: "link", linkUserId: "me", identityUserId: "someone" });
  assert.equal(taken.action === "refuse" && taken.reason, "already_linked");
});

test("emailDomainAllowed", () => {
  assert.equal(emailDomainAllowed("a@acme.com", null), true);
  assert.equal(emailDomainAllowed("a@acme.com", "acme.com,acme.org"), true);
  assert.equal(emailDomainAllowed("a@evil.com", "acme.com"), false);
  assert.equal(emailDomainAllowed("a@sub.acme.com", "acme.com"), false);
});

test("policy: provider start/callback are public, managing providers is not; lock-out checks count identities", () => {
  assert.equal(isPublicPath("/api/auth/providers/abc/start"), true);
  assert.equal(isPublicPath("/api/auth/providers/abc/callback"), true);
  assert.equal(isPublicPath("/api/auth/providers/abc"), false);
  assert.equal(isPublicPath("/api/auth/providers/abc/start/x"), false);
  assert.equal(isPublicPath("/api/auth/sign-in-providers"), false);
  assert.equal(isPublicPath("/api/auth/identities/x"), false);
  assert.equal(isPublicPath("/api/auth/ssh-keys"), false);

  const passwordless = { passwordHash: null, passwordLoginDisabled: false, passkeyCount: 1 };
  assert.match(checkPasskeyRemoval(passwordless) ?? "", /only way/);
  assert.equal(checkPasskeyRemoval({ ...passwordless, identityCount: 1 }), null);
  assert.match(checkIdentityRemoval({ ...passwordless, passkeyCount: 0, identityCount: 1 }) ?? "", /only way/);
  assert.equal(checkIdentityRemoval({ ...passwordless, passkeyCount: 0, identityCount: 2 }), null);
  assert.equal(checkIdentityRemoval({ ...passwordless, identityCount: 1 }), null);
  assert.equal(checkIdentityRemoval({ passwordHash: "x", passwordLoginDisabled: false, passkeyCount: 0, identityCount: 1 }), null);
});
