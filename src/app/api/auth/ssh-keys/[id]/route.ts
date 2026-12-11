import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { requireSession } from "@/lib/auth/session";
import { jsonError, readJson } from "@/lib/auth/http";
import { removeUserSshKeyFile, SSH_KEY_VIEW_SELECT } from "@/lib/ssh-keys-store";

export const dynamic = "force-dynamic";

/** Rename one of the signed-in account's SSH keys. */
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireSession(req);
  if (!auth.ok) return auth.response;
  const { id } = await params;
  const body = await readJson(req);
  const name = typeof body.name === "string" ? body.name.trim().slice(0, 100) : "";
  if (!name) return jsonError(400, "Give the key a name.");
  const updated = await prisma.userSshKey.updateMany({ where: { id, userId: auth.session.user.id }, data: { name } });
  if (updated.count === 0) return jsonError(404, "Key not found");
  return NextResponse.json(await prisma.userSshKey.findUnique({ where: { id }, select: SSH_KEY_VIEW_SELECT }));
}

/** Delete one of the signed-in account's SSH keys; it stops working for new git operations at once. */
export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireSession(req);
  if (!auth.ok) return auth.response;
  const { id } = await params;
  const userId = auth.session.user.id;
  const deleted = await prisma.userSshKey.deleteMany({ where: { id, userId } });
  if (deleted.count === 0) return jsonError(404, "Key not found");
  await removeUserSshKeyFile(userId, id);
  console.log(`[auth] ssh key ${id} removed by ${auth.session.user.email}`);
  return NextResponse.json({ ok: true });
}
