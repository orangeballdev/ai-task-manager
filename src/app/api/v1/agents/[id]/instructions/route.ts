import { NextRequest, NextResponse } from "next/server";
import { authenticateApiRequest, apiError } from "@/lib/api-auth";
import { listInstructionVersions } from "@/lib/agent-self-review-store";

// GET /api/v1/agents/{id}/instructions — instruction versions, newest first. See src/lib/api-endpoints.ts.
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const result = await listInstructionVersions((await params).id, { limit: req.nextUrl.searchParams.get("limit") ?? undefined });
  if (!result.ok) return apiError(result.status, result.message, result.code);
  return NextResponse.json({ data: result.value });
}
