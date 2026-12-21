import { NextRequest, NextResponse } from "next/server";
import { wakeAgent } from "@/lib/agents-store";

// POST /api/agents/{id}/wake — "Wake now": queue one cycle (the worker runs it within ~30 s).
export async function POST(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const result = await wakeAgent((await params).id, { trigger: "manual" });
  if (!result.ok) return NextResponse.json({ error: result.message, code: result.code }, { status: result.status });
  return NextResponse.json(result.value, { status: 202 });
}
