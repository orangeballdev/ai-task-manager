import { NextRequest, NextResponse } from "next/server";
import { authenticateApiRequest, apiError } from "@/lib/api-auth";
import { pauseAgent } from "@/lib/agents-store";

// POST /api/v1/agents/{id}/pause — stop scheduled and triggered wakes. Optional body { reason }.
// Same service as the MCP pause_agent tool. See src/lib/api-endpoints.ts.
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const result = await pauseAgent((await params).id, { reason: body && typeof body === "object" ? body.reason : undefined });
  if (!result.ok) return apiError(result.status, result.message, result.code);
  return NextResponse.json({ data: result.value });
}
