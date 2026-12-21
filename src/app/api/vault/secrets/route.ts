import { NextRequest, NextResponse } from "next/server";
import { createVaultSecret, listVaultSecrets, vaultKeySource } from "@/lib/vault/store";
import { SECRET_KIND_META } from "@/lib/vault/vault";
import { vaultActor } from "@/lib/vault/http";

// GET /api/vault/secrets — the vault's secrets (metadata and grants, never values) and where
// the encryption key comes from. POST stores a new secret. See docs/design/secrets-vault.md.
export async function GET() {
  const secrets = await listVaultSecrets();
  return NextResponse.json({ secrets, keySource: vaultKeySource(), kinds: SECRET_KIND_META });
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  const result = await createVaultSecret(body, await vaultActor(req));
  if (!result.ok) return NextResponse.json({ error: result.message, code: result.code }, { status: result.status });
  return NextResponse.json(result.value, { status: 201 });
}
