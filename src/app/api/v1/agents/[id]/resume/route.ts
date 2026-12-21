import { NextRequest, NextResponse } from "next/server";
import { authenticateApiRequest, apiError } from "@/lib/api-auth";
import { resumeAgent } from "@/lib/agents-store";

// POST /api/v1/agents/{id}/resume — paused/blocked → active; a blocked agent only when its
// budgets now allow it (409 budget_exceeded otherwise). Same service as the MCP resume_agent
// tool. See src/lib/api-endpoints.ts.
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const result = await resumeAgent((await params).id);
  if (!result.ok) return apiError(result.status, result.message, result.code);
  return NextResponse.json({ data: result.value });
}
