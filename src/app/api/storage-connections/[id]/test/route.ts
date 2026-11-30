import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { parseStorageConnectionInput } from "@/lib/storage";
import { testStorageConnection } from "@/lib/storage-runtime";

/**
 * POST /api/storage-connections/[id]/test — probes a connection: list, then (if writable) a
 * put+delete. `id` is normally a saved connection's id, with an optional JSON body of field
 * overrides (so the form can test unsaved edits before saving them); `id: "new"` tests an
 * entirely unsaved form (full connection body required).
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const body = await req.json().catch(() => null);

  if (id === "new") {
    if (!body || typeof body !== "object") return NextResponse.json({ error: "Invalid body" }, { status: 400 });
    const parsed = parseStorageConnectionInput(body);
    if (!parsed.ok) return NextResponse.json({ error: parsed.message, field: parsed.field }, { status: 400 });
    const result = await testStorageConnection({ id: "new", ...parsed.value });
    return NextResponse.json(result);
  }

  const existing = await prisma.storageConnection.findUnique({ where: { id } });
  if (!existing) return NextResponse.json({ error: "Not found" }, { status: 404 });

  let conn = existing;
  if (body && typeof body === "object" && Object.keys(body).length > 0) {
    const merged = { ...existing, ...(body as Record<string, unknown>) };
    const parsed = parseStorageConnectionInput(merged, existing);
    if (!parsed.ok) return NextResponse.json({ error: parsed.message, field: parsed.field }, { status: 400 });
    conn = { ...existing, ...parsed.value };
  }

  const result = await testStorageConnection(conn);
  return NextResponse.json(result);
}
