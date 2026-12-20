import { NextRequest, NextResponse } from "next/server";
import { authenticateApiRequest, apiError } from "@/lib/api-auth";
import { addRepoMemory, listRepoMemory, type MemoryServiceResult } from "@/lib/repo-memory-store";

// Public API — a saved repository's memory (lessons learned from reviews). Same service
// layer as the Repositories page and the MCP memory tools. Documented in
// src/lib/api-endpoints.ts; keep the two in sync.

function respond<T>(result: MemoryServiceResult<T>, status = 200): NextResponse {
  if (!result.ok) return apiError(result.status, result.message, result.code);
  return NextResponse.json({ data: result.value }, { status });
}

export async function GET(req: NextRequest) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const url = req.nextUrl.searchParams.get("url");
  const includeArchived = ["1", "true"].includes(req.nextUrl.searchParams.get("includeArchived") ?? "");
  return respond(await listRepoMemory(url, includeArchived));
}

export async function POST(req: NextRequest) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) return apiError(400, "Request body must be a JSON object.", "invalid_request");
  return respond(await addRepoMemory(body as Record<string, unknown>), 201);
}
