// Shared helpers for the public /api/v1/teams routes: turn a team-service result into
// the v1 `{ data }` / `{ error: { message, code } }` envelope. Documented in
// src/lib/docs-content/api.ts; keep the two in sync.
import { NextRequest, NextResponse } from "next/server";
import { apiError } from "@/lib/api-auth";
import type { TeamServiceResult } from "@/lib/team-service";

const HINTS: Partial<Record<string, string>> = {
  team_not_found: "GET /api/v1/teams lists teams.",
  member_not_found: "GET /api/v1/teams/{id} lists the team's member ids.",
};

export function respondTeam<T>(result: TeamServiceResult<T>, status = 200): NextResponse {
  if (!result.ok) {
    const hint = HINTS[result.code];
    return apiError(result.status, hint ? `${result.message} ${hint}` : result.message, result.code);
  }
  return NextResponse.json({ data: result.value }, { status });
}

/** The JSON object body, or null when it's missing or not an object. */
export async function readJsonObject(req: NextRequest): Promise<Record<string, unknown> | null> {
  const body = await req.json().catch(() => null);
  return body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : null;
}

export const BODY_NOT_OBJECT = "Request body must be a JSON object.";
