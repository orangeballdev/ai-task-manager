import { NextRequest, NextResponse } from "next/server";
import { deleteVaultSecret, getVaultSecret, updateVaultSecret } from "@/lib/vault/store";
import { vaultActor } from "@/lib/vault/http";

type Params = { params: Promise<{ id: string }> };

// GET / PATCH / DELETE /api/vault/secrets/[id] — metadata only; PATCH { value } replaces the
// stored value (there is no way to read it back).
export async function GET(_req: NextRequest, { params }: Params) {
  const result = await getVaultSecret((await params).id);
  if (!result.ok) return NextResponse.json({ error: result.message, code: result.code }, { status: result.status });
  return NextResponse.json(result.value);
}

export async function PATCH(req: NextRequest, { params }: Params) {
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  const result = await updateVaultSecret((await params).id, body, await vaultActor(req));
  if (!result.ok) return NextResponse.json({ error: result.message, code: result.code }, { status: result.status });
  return NextResponse.json(result.value);
}

export async function DELETE(req: NextRequest, { params }: Params) {
  const result = await deleteVaultSecret((await params).id, await vaultActor(req));
  if (!result.ok) return NextResponse.json({ error: result.message, code: result.code }, { status: result.status });
  return NextResponse.json(result.value);
}
