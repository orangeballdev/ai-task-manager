import { NextRequest, NextResponse } from "next/server";
import { listInstructionVersions } from "@/lib/agent-self-review-store";

// GET /api/agents/{id}/instructions — the agent's instruction versions, newest first.
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const result = await listInstructionVersions((await params).id, { limit: req.nextUrl.searchParams.get("limit") ?? undefined });
  return result.ok ? NextResponse.json(result.value) : NextResponse.json({ error: result.message, code: result.code }, { status: result.status });
}
