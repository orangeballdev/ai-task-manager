import { NextRequest, NextResponse } from "next/server";
import { proposeMemoryNote } from "@/lib/agent-memory-store";

// POST /api/agents/{id}/memory/notes — propose a learned note { text, reason? }; it waits on the agent's Memory tab.
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const body = await req.json().catch(() => null);
  const result = await proposeMemoryNote((await params).id, body);
  return result.ok ? NextResponse.json(result.value, { status: 201 }) : NextResponse.json({ error: result.message, code: result.code }, { status: result.status });
}
