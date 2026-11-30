import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { listStorageObjects } from "@/lib/storage-runtime";

// GET /api/storage-connections/[id]/browse?prefix=&token= — one page of a bucket listing
// (folder-style), for the input/output pickers. Only enabled connections may be browsed.
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const conn = await prisma.storageConnection.findUnique({ where: { id } });
  if (!conn || !conn.isEnabled) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const prefix = req.nextUrl.searchParams.get("prefix") ?? undefined;
  const token = req.nextUrl.searchParams.get("token") ?? undefined;
  try {
    const result = await listStorageObjects(conn, { prefix, continuationToken: token, maxKeys: 200 });
    return NextResponse.json(result);
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Failed to list objects" }, { status: 502 });
  }
}
