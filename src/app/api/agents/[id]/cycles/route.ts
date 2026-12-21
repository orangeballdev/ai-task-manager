import { NextRequest, NextResponse } from "next/server";
import { listCycles } from "@/lib/agents-store";

// GET /api/agents/{id}/cycles?limit=… — the Agents page's cycle history (with inputs summaries).
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const result = await listCycles((await params).id, { limit: req.nextUrl.searchParams.get("limit") ?? undefined });
  if (!result.ok) return NextResponse.json({ error: result.message, code: result.code }, { status: result.status });
  return NextResponse.json(result.value);
}
