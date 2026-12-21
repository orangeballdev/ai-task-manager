import { NextRequest, NextResponse } from "next/server";
import { deleteApprovalRule, updateApprovalRule } from "@/lib/approval-rules-store";

type Params = { params: Promise<{ id: string }> };

// PATCH / DELETE /api/approval-rules/[id] — edit (effect, config, note, enabled) or remove a rule.
export async function PATCH(req: NextRequest, { params }: Params) {
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  const result = await updateApprovalRule((await params).id, body);
  if (!result.ok) return NextResponse.json({ error: result.message, code: result.code }, { status: result.status });
  return NextResponse.json(result.value);
}

export async function DELETE(_req: NextRequest, { params }: Params) {
  const result = await deleteApprovalRule((await params).id);
  if (!result.ok) return NextResponse.json({ error: result.message, code: result.code }, { status: result.status });
  return NextResponse.json(result.value);
}
