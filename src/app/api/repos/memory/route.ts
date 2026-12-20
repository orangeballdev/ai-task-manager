import { NextRequest, NextResponse } from "next/server";
import { addRepoMemory, listRepoMemory, type MemoryServiceResult } from "@/lib/repo-memory-store";

// Repositories page → a saved repo's "Memory" section. Same service layer
// (src/lib/repo-memory-store.ts) as /api/v1/repos/memory and the MCP memory tools.

function respond<T>(result: MemoryServiceResult<T>, status = 200): NextResponse {
  if (!result.ok) return NextResponse.json({ error: result.message, code: result.code }, { status: result.status });
  return NextResponse.json(result.value, { status });
}

// GET /api/repos/memory?url=…[&includeArchived=1]
export async function GET(req: NextRequest) {
  const url = req.nextUrl.searchParams.get("url");
  const includeArchived = ["1", "true"].includes(req.nextUrl.searchParams.get("includeArchived") ?? "");
  return respond(await listRepoMemory(url, includeArchived));
}

// POST /api/repos/memory { url, text, category?, pinned? } — a lesson written by the user.
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "Request body must be a JSON object." }, { status: 400 });
  }
  return respond(await addRepoMemory(body as Record<string, unknown>), 201);
}
