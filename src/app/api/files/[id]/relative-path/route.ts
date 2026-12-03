import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { fileRefPath } from "@/lib/file-refs";
import { isAgentToolEntryId } from "@/lib/file-tree";
import { findAgentToolEntry } from "@/lib/agent-tool-entries";

// GET /api/files/[id]/relative-path — the `files/…` path "Copy relative path" puts on the
// clipboard. Pasted into a task's description or context, the worker copies that file (or
// folder) into the same relative path in the task's workspace (src/lib/file-refs.ts).
// Files → Agent tools items are already on every worker, so for them it's the absolute path
// agents use (`absolute: true`).
export async function GET(_: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (isAgentToolEntryId(id)) {
    const entry = await findAgentToolEntry(prisma, id);
    if (!entry) return NextResponse.json({ error: "File not found" }, { status: 404 });
    if (!entry.agentTool.path) return NextResponse.json({ error: "It isn't a single file, so it has no path" }, { status: 400 });
    return NextResponse.json({ path: entry.agentTool.path, absolute: true });
  }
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
