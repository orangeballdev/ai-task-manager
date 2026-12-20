import { NextRequest, NextResponse } from "next/server";
import { findSession } from "@/lib/auth/session";
import { SESSION_COOKIE } from "@/lib/auth/policy";
import { deleteUserPreference, updateUserPreference, type PreferenceServiceResult } from "@/lib/user-preferences-store";

function respond<T>(result: PreferenceServiceResult<T>): NextResponse {
  if (!result.ok) return NextResponse.json({ error: result.message, code: result.code }, { status: result.status });
  return NextResponse.json(result.value);
}

async function userId(req: NextRequest): Promise<string | null> {
  return (await findSession(req.cookies.get(SESSION_COOKIE)?.value))?.user.id ?? null;
}

// PATCH /api/preferences/:id { text?, category? }
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "Request body must be a JSON object." }, { status: 400 });
  }
  return respond(await updateUserPreference(await userId(req), id, body as Record<string, unknown>));
}

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return respond(await deleteUserPreference(await userId(req), id));
}
