import { NextRequest, NextResponse } from "next/server";
import { deleteAgent, getAgent, updateAgent } from "@/lib/agents-store";

type Params = { params: Promise<{ id: string }> };
const err = (r: { status: number; message: string; code: string }) => NextResponse.json({ error: r.message, code: r.code }, { status: r.status });

export async function GET(_req: NextRequest, { params }: Params) {
  const result = await getAgent((await params).id);
  return result.ok ? NextResponse.json(result.value) : err(result);
}

// PATCH /api/agents/{id} — any agent field, e.g. { status: "paused" } or { budgets: { perWeekTokens: 5000000 } }
export async function PATCH(req: NextRequest, { params }: Params) {
  const body = await req.json().catch(() => null);
  const result = await updateAgent((await params).id, body);
  return result.ok ? NextResponse.json(result.value) : err(result);
}

export async function DELETE(_req: NextRequest, { params }: Params) {
  const result = await deleteAgent((await params).id);
  return result.ok ? NextResponse.json(result.value) : err(result);
}
