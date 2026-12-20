import { NextRequest, NextResponse } from "next/server";
import { findSession } from "@/lib/auth/session";
import { SESSION_COOKIE } from "@/lib/auth/policy";
import { startSuggestionScan } from "@/lib/task-suggestions-store";

// POST /api/task-proposals/scan { repoUrl } — "Scan now" on the Repositories / Suggested pages.
// Works whether or not the repo opted in to scheduled scans.
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) return NextResponse.json({ error: "Request body must be a JSON object." }, { status: 400 });
  const userId = (await findSession(req.cookies.get(SESSION_COOKIE)?.value))?.user.id ?? null;
  const result = await startSuggestionScan((body as Record<string, unknown>).repoUrl, { trigger: "manual", createdByUserId: userId });
  if (!result.ok) return NextResponse.json({ error: result.message, code: result.code }, { status: result.status });
  return NextResponse.json(result.value, { status: 201 });
}
