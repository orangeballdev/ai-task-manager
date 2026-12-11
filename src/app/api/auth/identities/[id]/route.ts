import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { requireSession } from "@/lib/auth/session";
import { jsonError } from "@/lib/auth/http";
import { checkIdentityRemoval } from "@/lib/auth/policy";

export const dynamic = "force-dynamic";

/** Disconnect one of the signed-in user's provider sign-ins, unless it's their only way in. */
export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireSession(req);
  if (!auth.ok) return auth.response;
  const { id } = await params;
  const userId = auth.session.user.id;
  const identity = await prisma.userIdentity.findFirst({ where: { id, userId } });
  if (!identity) return jsonError(404, "Connected sign-in not found");
  const user = await prisma.user.findUnique({
    where: { id: userId },
    include: { _count: { select: { passkeys: true, identities: true } } },
  });
  if (!user) return jsonError(401, "Not signed in");
  const err = checkIdentityRemoval({
    passwordHash: user.passwordHash,
    passwordLoginDisabled: user.passwordLoginDisabled,
    passkeyCount: user._count.passkeys,
    identityCount: user._count.identities,
  });
  if (err) return jsonError(400, err);
  await prisma.userIdentity.delete({ where: { id } });
  return NextResponse.json({ ok: true });
}
