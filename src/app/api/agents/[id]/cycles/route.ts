import { NextRequest, NextResponse } from "next/server";
import { listCycles } from "@/lib/agents-store";

// GET /api/agents/{id}/cycles?limit=…&include=<cycleId> — the Agents page's cycle history (with inputs
// summaries); include adds an older cycle a link points at.
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const q = req.nextUrl.searchParams;
  const result = await listCycles((await params).id, { limit: q.get("limit") ?? undefined, include: q.get("include") ?? undefined });
  if (!result.ok) return NextResponse.json({ error: result.message, code: result.code }, { status: result.status });
  return NextResponse.json(result.value);
}
