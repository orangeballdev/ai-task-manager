import { NextRequest, NextResponse } from "next/server";
import { authenticateApiRequest, apiError } from "@/lib/api-auth";
import { restoreInstructionVersion } from "@/lib/agent-self-review-store";
import { readJsonObject } from "../../../../task-proposals/_body";

// POST /api/v1/agents/{id}/instructions/restore { versionId } — restore an earlier version. See src/lib/api-endpoints.ts.
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const body = await readJsonObject(req);
  if (!body) return apiError(400, "Request body must be a JSON object.", "invalid_request");
  const result = await restoreInstructionVersion((await params).id, body.versionId, auth.apiKey.createdByUserId ?? "api");
  if (!result.ok) return apiError(result.status, result.message, result.code);
  return NextResponse.json({ data: result.value });
}
