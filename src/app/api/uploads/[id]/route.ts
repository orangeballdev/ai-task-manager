import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { appendUploadChunk, deleteUnusedUpload, getUploadStatus } from "@/lib/local-uploads";

// The UI's half of the chunked upload (signed-in session, enforced by the proxy).
// The public API's equivalent is /api/v1/uploads/[id]. See src/lib/local-uploads.ts.

export async function GET(_: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const status = await getUploadStatus(id);
  if (!status) return NextResponse.json({ error: "Upload not found." }, { status: 404 });
  return NextResponse.json(status);
}

/** Appends one chunk (raw body) at `?offset=N`. */
export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const offset = Number(req.nextUrl.searchParams.get("offset"));
  if (!Number.isInteger(offset) || offset < 0) {
    return NextResponse.json({ error: "'offset' must be a whole number." }, { status: 400 });
  }
  const r = await appendUploadChunk(id, offset, new Uint8Array(await req.arrayBuffer()));
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
  return NextResponse.json(r.value);
}

export async function DELETE(_: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const r = await deleteUnusedUpload(prisma, id);
  if (r === "invalid") return NextResponse.json({ error: "Invalid upload id." }, { status: 400 });
  if (r === "in_use") return NextResponse.json({ error: "A task still uses this file." }, { status: 409 });
  return NextResponse.json({ ok: true });
}
