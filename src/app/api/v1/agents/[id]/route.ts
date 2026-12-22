import { NextRequest, NextResponse } from "next/server";
import { authenticateApiRequest, apiError } from "@/lib/api-auth";
import { deleteAgent, getAgent, updateAgent } from "@/lib/agents-store";
import { readJsonObject } from "../../task-proposals/_body";

type Params = { params: Promise<{ id: string }> };

// GET / PATCH / DELETE /api/v1/agents/{id} — see src/lib/api-endpoints.ts.
export async function GET(req: NextRequest, { params }: Params) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const result = await getAgent((await params).id);
  if (!result.ok) return apiError(result.status, result.message, result.code);
  return NextResponse.json({ data: result.value });
}

export async function PATCH(req: NextRequest, { params }: Params) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const body = await readJsonObject(req);
  if (!body) return apiError(400, "Request body must be a JSON object.", "invalid_request");
  const result = await updateAgent((await params).id, body, undefined, auth.apiKey.createdByUserId ?? "api");
  if (!result.ok) return apiError(result.status, result.message, result.code);
  return NextResponse.json({ data: result.value });
}

export async function DELETE(req: NextRequest, { params }: Params) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const result = await deleteAgent((await params).id);
  if (!result.ok) return apiError(result.status, result.message, result.code);
  return NextResponse.json({ data: result.value });
}
