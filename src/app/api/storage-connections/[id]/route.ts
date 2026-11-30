import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { maskStorageConnection, parseStorageConnectionInput } from "@/lib/storage";

export async function GET(_: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const row = await prisma.storageConnection.findUnique({ where: { id } });
  if (!row) return NextResponse.json({ error: "Not found" }, { status: 404 });
  return NextResponse.json(maskStorageConnection(row));
}

/** Fields left out keep their stored value; a masked secret keeps the stored secret. Takes
 * effect from the next task run (and for Browse/Test, immediately). */
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const existing = await prisma.storageConnection.findUnique({ where: { id } });
  if (!existing) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object") return NextResponse.json({ error: "Invalid body" }, { status: 400 });
  const merged = { ...existing, ...(body as Record<string, unknown>) };
  const parsed = parseStorageConnectionInput(merged, existing);
  if (!parsed.ok) return NextResponse.json({ error: parsed.message, field: parsed.field }, { status: 400 });
  const row = await prisma.storageConnection.update({ where: { id }, data: parsed.value });
  return NextResponse.json(maskStorageConnection(row));
}

export async function DELETE(_: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  try {
    await prisma.storageConnection.delete({ where: { id } });
    return new NextResponse(null, { status: 204 });
  } catch {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
}
