import { NextRequest, NextResponse } from "next/server";
import { authenticateApiRequest, apiError } from "@/lib/api-auth";
import { markInboxRead } from "@/lib/inbox-store";
import { readJsonObject } from "../../task-proposals/_body";

// Public API — mark Inbox items read or unread for the API key's owner: { ids: string[], read?: boolean }
// (read defaults to true). Same as opening an item / "Mark unread" in the app. Documented in
// src/lib/api-endpoints.ts.
export async function POST(req: NextRequest) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const body = await readJsonObject(req);
  if (!body) return apiError(400, "Request body must be a JSON object.", "invalid_request");
  const result = await markInboxRead(body, { userId: auth.apiKey.createdByUserId });
  if (!result.ok) return apiError(result.status, result.message, result.code);
  return NextResponse.json({ data: result.value });
}
