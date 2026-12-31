import { NextRequest, NextResponse } from "next/server";
import { proposeMemoryNote } from "@/lib/agent-memory-store";

// POST /api/agents/{id}/memory/notes — add a learned note { text, reason?, noteId? = replace that one }. It is active at once, or waits on the Memory tab when the agent requires approval.
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const body = await req.json().catch(() => null);
  const result = await proposeMemoryNote((await params).id, body);
  return result.ok ? NextResponse.json({ ...result.value.note, outcome: result.value.outcome }, { status: result.value.outcome === "updated" ? 200 : 201 }) : NextResponse.json({ error: result.message, code: result.code }, { status: result.status });
}
