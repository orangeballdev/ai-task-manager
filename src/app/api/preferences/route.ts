import { NextRequest, NextResponse } from "next/server";
import { findSession } from "@/lib/auth/session";
import { SESSION_COOKIE } from "@/lib/auth/policy";
import {
  addUserPreference,
  getPreferenceProfile,
  updatePreferenceSettings,
  type PreferenceServiceResult,
} from "@/lib/user-preferences-store";

// Settings → Preferences: the signed-in user's style profile (or the shared "local" one while
// sign-in is off). Same service layer (src/lib/user-preferences-store.ts) as
// /api/v1/preferences, the MCP preference tools and the assistant.

function respond<T>(result: PreferenceServiceResult<T>, status = 200): NextResponse {
  if (!result.ok) return NextResponse.json({ error: result.message, code: result.code }, { status: result.status });
  return NextResponse.json(result.value, { status });
}

async function userId(req: NextRequest): Promise<string | null> {
  return (await findSession(req.cookies.get(SESSION_COOKIE)?.value))?.user.id ?? null;
}

async function jsonBody(req: NextRequest): Promise<Record<string, unknown> | null> {
  const body = await req.json().catch(() => null);
  return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
}

// GET /api/preferences → { user, enabled, tokenBudget, maxPreferences, categories, preferences }
export async function GET(req: NextRequest) {
  return respond(await getPreferenceProfile(await userId(req)));
}

// POST /api/preferences { text, category? } — a preference the user wrote.
export async function POST(req: NextRequest) {
  const body = await jsonBody(req);
  if (!body) return NextResponse.json({ error: "Request body must be a JSON object." }, { status: 400 });
  return respond(await addUserPreference(await userId(req), body), 201);
}

// PATCH /api/preferences { enabled?, tokenBudget? }
export async function PATCH(req: NextRequest) {
  const body = await jsonBody(req);
  if (!body) return NextResponse.json({ error: "Request body must be a JSON object." }, { status: 400 });
  return respond(await updatePreferenceSettings(await userId(req), body));
}
