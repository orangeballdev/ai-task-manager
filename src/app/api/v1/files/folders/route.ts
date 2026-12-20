import { NextRequest, NextResponse } from "next/server";
import { authenticateApiRequest, apiError } from "@/lib/api-auth";
import { ensureFolderPath } from "@/lib/files-write-store";

// Public API — make a folder in Files by path, with any missing parents (like mkdir -p).
// Existing folders along the way are reused, so it's safe to call again.
export async function POST(req: NextRequest) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const body = (await req.json().catch(() => null)) as { path?: unknown } | null;
  if (typeof body?.path !== "string" || !body.path.trim()) return apiError(400, "'path' is required, e.g. \"Footage/December\".", "invalid_request");
  const r = await ensureFolderPath(body.path);
  if (!r.ok) return apiError(r.status, r.error, r.status === 409 ? "name_taken" : "invalid_path");
  return NextResponse.json(r.value, { status: r.value.created.length ? 201 : 200 });
}
