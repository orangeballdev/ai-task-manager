import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { completeSignInRedirect } from "@/lib/auth/http";
import { recordAuthEvent } from "@/lib/auth/audit";
import { isSecureRequest } from "@/lib/auth/policy";
import { decideProviderSignIn, OAUTH_STATE_COOKIE, parseAttempt } from "@/lib/auth/oauth-providers";
import { completeProviderSignIn } from "@/lib/auth/oauth-runtime";

// Public (isPublicPath): where the provider sends the browser back. Checks the attempt
// belongs to this browser (tm_oauth cookie + state), trades the code for tokens (PKCE),
// reads who signed in, then signs in / links / creates the account per
// decideProviderSignIn(). Every outcome is a redirect.
export const dynamic = "force-dynamic";

function clearStateCookie(res: NextResponse, req: NextRequest): NextResponse {
  res.cookies.set(OAUTH_STATE_COOKIE, "", {
    httpOnly: true,
    sameSite: "lax",
    secure: isSecureRequest(req.headers.get("x-forwarded-proto"), req.nextUrl.protocol),
    path: "/api/auth/providers",
    maxAge: 0,
  });
  return res;
}

function redirectWithError(req: NextRequest, mode: "signin" | "link", message: string): NextResponse {
  const to = mode === "link" ? new URL("/settings/account", req.url) : new URL("/login", req.url);
  to.searchParams.set("error", message);
  if (mode === "link") to.hash = "connected-sign-ins";
  return clearStateCookie(NextResponse.redirect(to, 303), req);
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const sp = req.nextUrl.searchParams;

  // The attempt is single-use: load it and delete it straight away.
  const challengeId = req.cookies.get(OAUTH_STATE_COOKIE)?.value;
  const row = challengeId ? await prisma.authChallenge.findUnique({ where: { id: challengeId } }) : null;
  if (row) await prisma.authChallenge.delete({ where: { id: row.id } }).catch(() => {});
  const attempt = row && row.type === "oauth" && new Date(row.expiresAt).getTime() > Date.now() ? parseAttempt(row.challenge) : null;
  const mode = attempt?.mode ?? "signin";

  if (!attempt || attempt.providerId !== id || !sp.get("state") || sp.get("state") !== attempt.state) {
    await recordAuthEvent(req.headers, { method: "provider", success: false, reason: "state_mismatch" });
    return redirectWithError(req, mode, "That sign-in link expired or was opened in a different browser. Try again.");
  }
  const providerError = sp.get("error");
  if (providerError) {
    const cancelled = providerError === "access_denied";
    await recordAuthEvent(req.headers, { method: "provider", success: false, reason: cancelled ? "cancelled" : "provider_error" });
    return redirectWithError(req, mode, cancelled ? "Sign-in was cancelled." : `The provider reported an error: ${sp.get("error_description") || providerError}`);
  }
  const code = sp.get("code");
  if (!code) return redirectWithError(req, mode, "The provider didn't return a sign-in code.");

  const provider = await prisma.authProvider.findUnique({ where: { id } });
  if (!provider || !provider.isEnabled) return redirectWithError(req, mode, "That sign-in option isn't available any more.");

  let profile;
  try {
    profile = await completeProviderSignIn(provider, code, attempt);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[auth] ${provider.name} sign-in failed:`, msg);
    await recordAuthEvent(req.headers, { method: "provider", success: false, reason: "provider_error" });
    return redirectWithError(req, mode, `Signing in with ${provider.name} failed: ${msg}.`);
  }

  const [identity, emailUser] = await Promise.all([
    prisma.userIdentity.findUnique({ where: { providerId_subject: { providerId: provider.id, subject: profile.subject } } }),
    profile.email ? prisma.user.findUnique({ where: { email: profile.email } }) : Promise.resolve(null),
  ]);
  const decision = decideProviderSignIn({
    mode: attempt.mode,
    linkUserId: attempt.linkUserId,
    profile,
    identityUserId: identity?.userId ?? null,
    emailUserId: emailUser?.id ?? null,
    allowSignUp: provider.allowSignUp,
    allowedDomains: provider.allowedDomains,
  });

  if (decision.action === "refuse") {
    await recordAuthEvent(req.headers, { method: "provider", success: false, email: profile.email || null, reason: decision.reason });
    return redirectWithError(req, attempt.mode, decision.message);
  }

  const now = new Date();
  const touchIdentity = { email: profile.email || null, lastUsedAt: now };
  const next = new URL(attempt.next, req.url);

  if (decision.action === "link") {
    await prisma.userIdentity.upsert({
      where: { providerId_subject: { providerId: provider.id, subject: profile.subject } },
      create: { userId: decision.userId, providerId: provider.id, subject: profile.subject, ...touchIdentity },
      update: touchIdentity,
    });
    console.log(`[auth] ${provider.name} account ${profile.email || profile.subject} connected to user ${decision.userId}`);
    const to = new URL("/settings/account", req.url);
    to.searchParams.set("linked", provider.name);
    to.hash = "connected-sign-ins";
    return clearStateCookie(NextResponse.redirect(to, 303), req);
  }

  if (decision.action === "signin") {
    await prisma.userIdentity.update({ where: { id: identity!.id }, data: touchIdentity });
    const user = await prisma.user.findUnique({ where: { id: decision.userId } });
    if (!user) return redirectWithError(req, "signin", "That account no longer exists.");
    return clearStateCookie(await completeSignInRedirect(req, user, "provider", next, { reason: provider.name }), req);
  }

  if (decision.action === "link_and_signin") {
    await prisma.userIdentity.create({
      data: { userId: decision.userId, providerId: provider.id, subject: profile.subject, ...touchIdentity },
    });
    return clearStateCookie(await completeSignInRedirect(req, emailUser!, "provider", next, { reason: provider.name }), req);
  }

  // decision.action === "create": a first sign-in through a provider that allows sign-up.
  const user = await prisma.user.create({
    data: {
      email: profile.email,
      name: profile.name?.slice(0, 100) || null,
      identities: { create: { providerId: provider.id, subject: profile.subject, ...touchIdentity } },
    },
  });
  return clearStateCookie(await completeSignInRedirect(req, user, "provider", next, { method: "signup", reason: provider.name }), req);
}
