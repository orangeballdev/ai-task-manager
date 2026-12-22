import { NextRequest, NextResponse } from "next/server";
import { giveAgentTask } from "@/lib/agents-store";

// POST /api/agents/{id}/tasks — give the agent a one-off task { description, title?, context?, repos?, outputType? }.
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const body = await req.json().catch(() => null);
  const result = await giveAgentTask((await params).id, body);
  return result.ok ? NextResponse.json(result.value, { status: 201 }) : NextResponse.json({ error: result.message, code: result.code }, { status: result.status });
}
