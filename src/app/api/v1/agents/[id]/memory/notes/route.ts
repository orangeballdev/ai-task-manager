import { NextRequest, NextResponse } from "next/server";
import { authenticateApiRequest, apiError } from "@/lib/api-auth";
import { proposeMemoryNote } from "@/lib/agent-memory-store";
import { readJsonObject } from "../../../../task-proposals/_body";

// POST /api/v1/agents/{id}/memory/notes — propose a learned note. See src/lib/api-endpoints.ts.
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const body = await readJsonObject(req);
  if (!body) return apiError(400, "Request body must be a JSON object.", "invalid_request");
  const result = await proposeMemoryNote((await params).id, body);
  if (!result.ok) return apiError(result.status, result.message, result.code);
  return NextResponse.json({ data: result.value }, { status: 201 });
}
