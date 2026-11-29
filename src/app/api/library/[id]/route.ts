import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { deleteLibraryFile, libraryFilePath, updateLibraryFile } from "@/lib/library-store";
import { parseLibraryWorkloads } from "@/lib/library";

/** PATCH /api/library/[id] { name?, description?, workloads? } */
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return NextResponse.json({ error: "Body must be JSON." }, { status: 400 });
  const r = await updateLibraryFile(prisma, id, body);
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
  return NextResponse.json({ ...r.value, workloads: parseLibraryWorkloads(r.value.workloads), path: libraryFilePath(r.value) });
}

/** DELETE /api/library/[id] — removes the file for good. Tasks that already ran keep their outputs. */
export async function DELETE(_: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!(await deleteLibraryFile(prisma, id))) return NextResponse.json({ error: "Library file not found." }, { status: 404 });
  return NextResponse.json({ ok: true });
}
