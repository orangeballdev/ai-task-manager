import { NextRequest, NextResponse } from "next/server";
import { getAgentMemory, updateAgentMemory } from "@/lib/agent-memory-store";

type Params = { params: Promise<{ id: string }> };
const err = (r: { status: number; message: string; code: string }) => NextResponse.json({ error: r.message, code: r.code }, { status: r.status });

// GET /api/agents/{id}/memory — pinned facts, approved learned notes, pending notes, usage vs the cap.
export async function GET(_req: NextRequest, { params }: Params) {
  const result = await getAgentMemory((await params).id);
  return result.ok ? NextResponse.json(result.value) : err(result);
}

// PATCH /api/agents/{id}/memory — { capTokens?, expiryCycles?, addPinned?, edit?, delete?, approve? }
export async function PATCH(req: NextRequest, { params }: Params) {
  const body = await req.json().catch(() => null);
  const result = await updateAgentMemory((await params).id, body);
  return result.ok ? NextResponse.json(result.value) : err(result);
}
