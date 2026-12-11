import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { findSession } from "@/lib/auth/session";
import { isSecureRequest, safeNextPath, SESSION_COOKIE } from "@/lib/auth/policy";
import {
  buildAuthorizationUrl,
  callbackPath,
  effectiveScopes,
  OAUTH_STATE_COOKIE,
  OAUTH_STATE_TTL_MS,
  pkceChallenge,
  publicOrigin,
  randomToken,
  serializeAttempt,
  type AuthProviderType,
} from "@/lib/auth/oauth-providers";
import { resolveEndpoints } from "@/lib/auth/oauth-runtime";

// Public (isPublicPath): starts a sign-in through a provider — a browser navigation that
// redirects to the provider with the authorization code flow + PKCE, and ties the attempt
// to this browser with the short-lived tm_oauth cookie. ?mode=link (signed in) connects
// the provider to the current account instead of signing in.
export const dynamic = "force-dynamic";

function back(req: NextRequest, mode: string, message: string): NextResponse {
  const to = mode === "link" ? new URL("/settings/account#connected-sign-ins", req.url) : new URL("/login", req.url);
  to.searchParams.set("error", message);
  return NextResponse.redirect(to, 303);
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const mode = req.nextUrl.searchParams.get("mode") === "link" ? "link" : "signin";
  const next = safeNextPath(req.nextUrl.searchParams.get("next"));

  const provider = await prisma.authProvider.findUnique({ where: { id } });
  if (!provider || !provider.isEnabled) return back(req, mode, "That sign-in option isn't available.");

  let linkUserId: string | null = null;
  if (mode === "link") {
    const session = await findSession(req.cookies.get(SESSION_COOKIE)?.value);
    if (!session) return back(req, "signin", "Sign in first, then connect the account.");
    linkUserId = session.user.id;
  }

  let endpoints;
  try {
    endpoints = await resolveEndpoints(provider);
  } catch (err) {
    console.error(`[auth] provider ${provider.name} unreachable:`, err);
    return back(req, mode, `${provider.name} can't be reached right now. Try again later.`);
  }

  const redirectUri = `${publicOrigin(req.headers, req.url)}${callbackPath(provider.id)}`;
  const state = randomToken();
  const verifier = randomToken(48);
  const nonce = randomToken();
  const challenge = await prisma.authChallenge.create({
    data: {
      type: "oauth",
      userId: linkUserId,
      expiresAt: new Date(Date.now() + OAUTH_STATE_TTL_MS),
      challenge: serializeAttempt({ providerId: provider.id, state, verifier, nonce, next, mode, linkUserId, redirectUri }),
    },
  });

  const url = buildAuthorizationUrl({
    authorizationEndpoint: endpoints.authorizationEndpoint,
    clientId: provider.clientId,
    redirectUri,
    scope: effectiveScopes(provider.type as AuthProviderType, provider.scopes),
    state,
    codeChallenge: pkceChallenge(verifier),
    nonce: endpoints.kind === "oidc" ? nonce : undefined,
    prompt: provider.type === "google" ? "select_account" : undefined,
  });
  const res = NextResponse.redirect(url, 303);
  res.cookies.set(OAUTH_STATE_COOKIE, challenge.id, {
    httpOnly: true,
    // Lax: the provider's redirect back is a top-level GET, which carries Lax cookies.
    sameSite: "lax",
    secure: isSecureRequest(req.headers.get("x-forwarded-proto"), req.nextUrl.protocol),
    path: "/api/auth/providers",
    maxAge: Math.floor(OAUTH_STATE_TTL_MS / 1000),
  });
  return res;
}
