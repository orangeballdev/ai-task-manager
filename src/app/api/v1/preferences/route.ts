import { NextRequest, NextResponse } from "next/server";
import { authenticateApiRequest, apiError } from "@/lib/api-auth";
import {
  addUserPreference,
  getPreferenceProfile,
  updatePreferenceSettings,
  type PreferenceServiceResult,
} from "@/lib/user-preferences-store";

// Public API — the style profile of the account that created the API key (the shared "local"
// profile for a key with no account). Same service layer as Settings → Preferences and the MCP
// preference tools. Documented in src/lib/api-endpoints.ts; keep the two in sync.

function respond<T>(result: PreferenceServiceResult<T>, status = 200): NextResponse {
  if (!result.ok) return apiError(result.status, result.message, result.code);
  return NextResponse.json({ data: result.value }, { status });
}

async function jsonBody(req: NextRequest): Promise<Record<string, unknown> | null> {
  const body = await req.json().catch(() => null);
  return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
}

export async function GET(req: NextRequest) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  return respond(await getPreferenceProfile(auth.apiKey.createdByUserId));
}

export async function POST(req: NextRequest) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const body = await jsonBody(req);
  if (!body) return apiError(400, "Request body must be a JSON object.", "invalid_request");
  return respond(await addUserPreference(auth.apiKey.createdByUserId, body), 201);
}

export async function PATCH(req: NextRequest) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const body = await jsonBody(req);
  if (!body) return apiError(400, "Request body must be a JSON object.", "invalid_request");
  return respond(await updatePreferenceSettings(auth.apiKey.createdByUserId, body));
}
