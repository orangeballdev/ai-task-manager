import { NextRequest, NextResponse } from "next/server";
import { authenticateApiRequest, apiError } from "@/lib/api-auth";
import {
  addRepository,
  listRepositories,
  removeRepository,
  updateRepository,
  type PublicSavedRepo,
  type RepoServiceResult,
} from "@/lib/repo-service";

// Public API — the saved repositories on the Repositories page. Same service layer
// (src/lib/repo-service.ts) as the internal /api/repos route and the MCP repository
// tools, so all three validate and fail the same way. Documented in
// src/lib/docs-content/api.ts; keep the two in sync.

const HINTS: Partial<Record<string, string>> = {
  repo_exists: "Use PATCH /api/v1/repos to change a saved repository.",
  repo_not_found: "GET /api/v1/repos lists saved repositories; POST saves a new one.",
};

function respond(result: RepoServiceResult<PublicSavedRepo>, status = 200): NextResponse {
  if (!result.ok) {
    const hint = HINTS[result.code];
    return apiError(result.status, hint ? `${result.message} ${hint}` : result.message, result.code);
  }
  return NextResponse.json({ data: result.value }, { status });
}

async function readBody(req: NextRequest): Promise<Record<string, unknown> | null> {
  const body = await req.json().catch(() => null);
  return body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : null;
}

export async function GET(req: NextRequest) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  return NextResponse.json({ data: await listRepositories() });
}

export async function POST(req: NextRequest) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const body = await readBody(req);
  if (!body) return apiError(400, "Request body must be a JSON object.", "invalid_request");
  return respond(await addRepository(body), 201);
}

export async function PATCH(req: NextRequest) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const body = await readBody(req);
  if (!body) return apiError(400, "Request body must be a JSON object.", "invalid_request");
  return respond(await updateRepository(body));
}

// The repo to remove can be named in a JSON body ({ "url": … }) or as ?url=…,
// since some HTTP clients won't send a body with DELETE.
export async function DELETE(req: NextRequest) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const queryUrl = req.nextUrl.searchParams.get("url");
  const body = queryUrl ? { url: queryUrl } : await readBody(req);
  if (!body) return apiError(400, "Name the repository with a JSON body { \"url\": … } or ?url=….", "invalid_request");
  return respond(await removeRepository(body));
}
