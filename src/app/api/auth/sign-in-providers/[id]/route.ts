import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { requireSession } from "@/lib/auth/session";
import { jsonError, readJson } from "@/lib/auth/http";
import { isAuthProviderType, validateProviderInput } from "@/lib/auth/oauth-providers";
import { checkProviderReachable, forgetProviderCaches } from "@/lib/auth/oauth-runtime";

export const dynamic = "force-dynamic";

/** Edit a provider. Fields left out keep their value; a blank client secret keeps the stored one. */
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireSession(req);
  if (!auth.ok) return auth.response;
  const { id } = await params;
  const existing = await prisma.authProvider.findUnique({ where: { id } });
  if (!existing) return jsonError(404, "Provider not found");
  if (!isAuthProviderType(existing.type)) return jsonError(400, "Unknown provider type");
  const v = validateProviderInput(await readJson(req), {
    type: existing.type,
    name: existing.name,
    clientId: existing.clientId,
    issuer: existing.issuer,
    scopes: existing.scopes,
    allowSignUp: existing.allowSignUp,
    allowedDomains: existing.allowedDomains,
    emailClaim: existing.emailClaim,
    nameClaim: existing.nameClaim,
    requireVerifiedEmail: existing.requireVerifiedEmail,
    isEnabled: existing.isEnabled,
    hasSecret: !!existing.clientSecret,
  });
  if (!v.ok) return jsonError(400, v.error);
  const updated = await prisma.authProvider.update({ where: { id }, data: v.data });
  // An edit applies to the next sign-in, not after the cached discovery document and keys expire.
  forgetProviderCaches(existing.issuer);
  forgetProviderCaches(updated.issuer);
  console.log(`[auth] sign-in provider "${updated.name}" updated by ${auth.session.user.email}`);
  const warning = updated.type !== "github" && updated.isEnabled ? await checkProviderReachable(updated) : null;
  return NextResponse.json({ ok: true, warning });
}

/** Remove a provider and every account link to it. */
export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireSession(req);
  if (!auth.ok) return auth.response;
  const { id } = await params;
  const deleted = await prisma.authProvider.deleteMany({ where: { id } });
  if (deleted.count === 0) return jsonError(404, "Provider not found");
  console.log(`[auth] sign-in provider ${id} deleted by ${auth.session.user.email}`);
  return NextResponse.json({ ok: true });
}
