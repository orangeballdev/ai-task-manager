import { NextRequest, NextResponse } from "next/server";
import { authenticateApiRequest, apiError } from "@/lib/api-auth";
import { deleteUserPreference, updateUserPreference, type PreferenceServiceResult } from "@/lib/user-preferences-store";

function respond<T>(result: PreferenceServiceResult<T>): NextResponse {
  if (!result.ok) return apiError(result.status, result.message, result.code);
  return NextResponse.json({ data: result.value });
}

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const { id } = await params;
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) return apiError(400, "Request body must be a JSON object.", "invalid_request");
  return respond(await updateUserPreference(auth.apiKey.createdByUserId, id, body as Record<string, unknown>));
}

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const { id } = await params;
  return respond(await deleteUserPreference(auth.apiKey.createdByUserId, id));
}
