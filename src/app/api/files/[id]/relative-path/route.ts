import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { fileRefPath } from "@/lib/file-refs";

// GET /api/files/[id]/relative-path — the `files/…` path "Copy relative path" puts on the
// clipboard. Pasted into a task's description or context, the worker copies that file (or
// folder) into the same relative path in the task's workspace (src/lib/file-refs.ts).
export async function GET(_: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const names: string[] = [];
  const seen = new Set<string>();
  let currentId: string | null = id;
  while (currentId) {
    if (seen.has(currentId) || seen.size > 64) {
      return NextResponse.json({ error: "Couldn't resolve the file's path" }, { status: 500 });
    }
    seen.add(currentId);
    const row: { name: string; parentId: string | null } | null = await prisma.file.findUnique({
      where: { id: currentId },
      select: { name: true, parentId: true },
    });
    if (!row) return NextResponse.json({ error: "File not found" }, { status: 404 });
    names.unshift(row.name);
    currentId = row.parentId;
  }
  return NextResponse.json({ path: fileRefPath(names) });
}
