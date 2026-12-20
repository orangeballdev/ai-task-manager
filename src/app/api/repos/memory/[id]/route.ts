import { NextRequest, NextResponse } from "next/server";
import { deleteRepoMemory, updateRepoMemory, type MemoryServiceResult } from "@/lib/repo-memory-store";

function respond<T>(result: MemoryServiceResult<T>): NextResponse {
  if (!result.ok) return NextResponse.json({ error: result.message, code: result.code }, { status: result.status });
  return NextResponse.json(result.value);
}

// PATCH /api/repos/memory/[id] { text?, category?, pinned?, status?, confidence? }
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "Request body must be a JSON object." }, { status: 400 });
  }
  return respond(await updateRepoMemory(id, body as Record<string, unknown>));
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return respond(await deleteRepoMemory(id));
}
