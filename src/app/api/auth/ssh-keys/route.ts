import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { requireSession } from "@/lib/auth/session";
import { jsonError, readJson } from "@/lib/auth/http";
import { generateEd25519Key, parsePrivateKey } from "@/lib/ssh-keys";
import { listSshKeys, SSH_KEY_VIEW_SELECT } from "@/lib/ssh-keys-store";

// The signed-in account's SSH keys (Settings → Account → SSH keys). Tasks the account
// creates clone and push private repos with them. Only public halves are ever returned.
export const dynamic = "force-dynamic";

const MAX_KEYS = 20;

export async function GET(req: NextRequest) {
  const auth = await requireSession(req);
  if (!auth.ok) return auth.response;
  return NextResponse.json(await listSshKeys(auth.session.user.id));
}

/**
 * { name, generate: true } creates a new ed25519 key pair on the server (the private key
 * never leaves it); { name, privateKey } imports an existing unencrypted key.
 */
export async function POST(req: NextRequest) {
  const auth = await requireSession(req);
  if (!auth.ok) return auth.response;
  const user = auth.session.user;
  const body = await readJson(req);
  const name = typeof body.name === "string" ? body.name.trim().slice(0, 100) : "";
  if (!name) return jsonError(400, "Give the key a name.");
  if ((await prisma.userSshKey.count({ where: { userId: user.id } })) >= MAX_KEYS) {
    return jsonError(400, `An account can have at most ${MAX_KEYS} SSH keys.`);
  }

  let key: { keyType: string; publicKey: string; fingerprint: string; privateKey: string };
  if (body.generate === true) {
    key = generateEd25519Key(`${user.email} ${name}`);
  } else {
    const parsed = parsePrivateKey(body.privateKey);
    if (!parsed.ok) return jsonError(400, parsed.error);
    key = parsed;
  }
  const duplicate = await prisma.userSshKey.findFirst({ where: { userId: user.id, fingerprint: key.fingerprint }, select: { name: true } });
  if (duplicate) return jsonError(409, `This key is already added as "${duplicate.name}".`);

  const created = await prisma.userSshKey.create({
    data: { userId: user.id, name, keyType: key.keyType, publicKey: key.publicKey, fingerprint: key.fingerprint, privateKey: key.privateKey },
    select: SSH_KEY_VIEW_SELECT,
  });
  console.log(`[auth] ssh key ${created.fingerprint} added by ${user.email}`);
  return NextResponse.json(created, { status: 201 });
}
