import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { AGENT_TOOL_READ_ONLY, isAgentToolEntryId, isVirtualFolderId } from "@/lib/file-tree";
import { findAgentToolEntry, removeAgentToolEntry } from "@/lib/agent-tool-entries";
import { checkMoveOrRename, deleteFileRows } from "@/lib/files-manage-store";
import { recordFileAccess } from "@/lib/file-access";

const fileSelect = {
  id: true,
  name: true,
  isFolder: true,
  mimeType: true,
  size: true,
  content: true,
  taskId: true,
  task: { select: { id: true, title: true } },
  parentId: true,
  protected: true,
  createdAt: true,
  updatedAt: true,
  lastAccessedAt: true,
  lastAccessedBy: true,
} as const;

export async function GET(_: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (isAgentToolEntryId(id)) {
    const entry = await findAgentToolEntry(prisma, id);
    return entry ? NextResponse.json(entry) : NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  const file = await prisma.file.findUnique({ where: { id }, select: fileSelect });
  if (!file) return NextResponse.json({ error: "Not found" }, { status: 404 });
  // Opening a file's page counts as an access (folders don't).
  if (!file.isFolder) void recordFileAccess(prisma, [file.id], "user");
  return NextResponse.json(file);
}

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (isAgentToolEntryId(id)) return NextResponse.json({ error: AGENT_TOOL_READ_ONLY }, { status: 400 });
  const body = await req.json() as { name?: string; content?: string; parentId?: string | null; protected?: boolean };
  const { name, content, parentId } = body;
  const isProtected = body.protected;

  if (name !== undefined || parentId !== undefined) {
    const checked = await checkMoveOrRename(id, { name, parentId });
    if (!checked.ok) return NextResponse.json({ error: checked.error }, { status: checked.status });
  } else if (!(await prisma.file.findUnique({ where: { id }, select: { id: true } }))) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  try {
    const file = await prisma.file.update({
      where: { id },
      data: {
        ...(name !== undefined && { name: name.trim() }),
        ...(content !== undefined && { content }),
        ...(parentId !== undefined && { parentId }),
        ...(isProtected !== undefined && { protected: isProtected }),
      },
      select: fileSelect,
    });
    return NextResponse.json(file);
  } catch {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
}

export async function DELETE(_: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (isAgentToolEntryId(id)) {
    // Files → Agent tools: deletes a Library file, or stops wanting a package/plugin download.
    const result = await removeAgentToolEntry(prisma, id);
    return result.ok ? new NextResponse(null, { status: 204 }) : NextResponse.json({ error: result.error }, { status: result.status });
  }
  try {
    if (isVirtualFolderId(id)) return NextResponse.json({ error: "Task outputs and Agent tools can't be deleted" }, { status: 400 });
    if ((await deleteFileRows([id])) === 0) return NextResponse.json({ error: "Not found" }, { status: 404 });
    return new NextResponse(null, { status: 204 });
  } catch {
    return NextResponse.json({ error: "Failed to delete file" }, { status: 500 });
  }
}
