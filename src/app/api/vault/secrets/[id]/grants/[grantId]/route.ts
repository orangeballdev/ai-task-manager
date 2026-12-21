import { NextRequest, NextResponse } from "next/server";
import { removeVaultGrant } from "@/lib/vault/store";
import { vaultActor } from "@/lib/vault/http";

type Params = { params: Promise<{ id: string; grantId: string }> };

// DELETE /api/vault/secrets/[id]/grants/[grantId] — revoke a grant (applies from the next run).
export async function DELETE(req: NextRequest, { params }: Params) {
  const { id, grantId } = await params;
  const result = await removeVaultGrant(id, grantId, await vaultActor(req));
  if (!result.ok) return NextResponse.json({ error: result.message, code: result.code }, { status: result.status });
  return NextResponse.json(result.value);
}
