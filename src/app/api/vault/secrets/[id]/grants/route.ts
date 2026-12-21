import { NextRequest, NextResponse } from "next/server";
import { addVaultGrant } from "@/lib/vault/store";
import { vaultActor } from "@/lib/vault/http";

type Params = { params: Promise<{ id: string }> };

// POST /api/vault/secrets/[id]/grants { scope: "task" | "agent", taskId | agentId, envVar? }
export async function POST(req: NextRequest, { params }: Params) {
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  const result = await addVaultGrant((await params).id, body, await vaultActor(req));
  if (!result.ok) return NextResponse.json({ error: result.message, code: result.code }, { status: result.status });
  return NextResponse.json(result.value, { status: 201 });
}
