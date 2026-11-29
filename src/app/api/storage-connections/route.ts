import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { maskStorageConnection, parseStorageConnectionInput } from "@/lib/storage";

// Settings → Storage CRUD for S3 / S3-compatible connections. Credentials are secrets: the
// API masks `secretAccessKey` on every response, and posting the mask back on update keeps
// the stored value (see parseStorageConnectionInput).

export async function GET() {
  const rows = await prisma.storageConnection.findMany({ orderBy: { name: "asc" } });
  return NextResponse.json(rows.map(maskStorageConnection));
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object") return NextResponse.json({ error: "Invalid body" }, { status: 400 });
  const parsed = parseStorageConnectionInput(body);
  if (!parsed.ok) return NextResponse.json({ error: parsed.message, field: parsed.field }, { status: 400 });
  const row = await prisma.storageConnection.create({ data: parsed.value });
  return NextResponse.json(maskStorageConnection(row), { status: 201 });
}
