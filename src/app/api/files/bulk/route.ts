import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { AGENT_TOOL_READ_ONLY, VIRTUAL_FOLDER_REFUSAL, isAgentToolEntryId, isVirtualFolderId } from "@/lib/file-tree";
import { removeAgentToolEntry } from "@/lib/agent-tool-entries";
import { sweepOrphanTaskFilesInBackground } from "@/lib/task-cleanup-store";

const MAX_IDS = 500;

type BulkBody = {
  action?: string;
  ids?: unknown;
  /** move only: destination folder id, or null for the root. */
  parentId?: string | null;
};

/** Ancestors of `folderId`, itself included (root last). */
async function ancestorIds(folderId: string): Promise<Set<string>> {
  const seen = new Set<string>();
  let current: string | null = folderId;
  while (current && !seen.has(current)) {
    seen.add(current);
    const row: { parentId: string | null } | null = await prisma.file.findUnique({
      where: { id: current },
      select: { parentId: true },
    });
    current = row?.parentId ?? null;
  }
  return seen;
}

// POST /api/files/bulk — act on several files/folders at once (the Files page's selection).
//   { action: "delete", ids }
//   { action: "move", ids, parentId }       parentId null = the root
//   { action: "protect" | "unprotect", ids }
// All-or-nothing: a move is checked in full (destination, folder-into-itself, name clashes)
// before anything changes, and the writes run in one transaction.
export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => ({}))) as BulkBody;
  const ids = Array.isArray(body.ids) ? [...new Set(body.ids.filter((v): v is string => typeof v === "string" && v !== ""))] : [];
  if (ids.length === 0) return NextResponse.json({ error: "ids must be a non-empty array of file ids" }, { status: 400 });
  if (ids.length > MAX_IDS) return NextResponse.json({ error: `At most ${MAX_IDS} items at a time` }, { status: 400 });
  if (ids.some(isVirtualFolderId)) {
    return NextResponse.json({ error: "Task outputs and Agent tools can't be changed" }, { status: 400 });
  }

  // Files → Agent tools items (not File rows) can only be removed.
  if (ids.some(isAgentToolEntryId)) {
    if (body.action !== "delete") return NextResponse.json({ error: AGENT_TOOL_READ_ONLY }, { status: 400 });
    if (!ids.every(isAgentToolEntryId)) {
      return NextResponse.json({ error: "Agent tools can't be deleted together with other files" }, { status: 400 });
    }
    for (const id of ids) {
      const result = await removeAgentToolEntry(prisma, id);
      if (!result.ok && result.status !== 404) return NextResponse.json({ error: result.error }, { status: result.status });
    }
    return NextResponse.json({ deleted: ids.length });
  }

  const rows: { id: string; name: string; parentId: string | null }[] = await prisma.file.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, parentId: true } });
  if (rows.length !== ids.length) return NextResponse.json({ error: "Some of the selected items no longer exist" }, { status: 404 });

  switch (body.action) {
    case "delete": {
      // Deleting a folder cascades to its contents.
      const result = await prisma.file.deleteMany({ where: { id: { in: ids } } });
      // Large outputs keep their bytes on disk; remove the ones no row points at any more.
      sweepOrphanTaskFilesInBackground(prisma);
      return NextResponse.json({ deleted: result.count });
    }
    case "protect":
    case "unprotect": {
      const result = await prisma.file.updateMany({
        where: { id: { in: ids } },
        data: { protected: body.action === "protect" },
      });
      return NextResponse.json({ updated: result.count });
    }
    case "move": {
      if (body.parentId === undefined) return NextResponse.json({ error: "parentId is required for move" }, { status: 400 });
      const parentId = body.parentId;
      if (isVirtualFolderId(parentId)) return NextResponse.json({ error: VIRTUAL_FOLDER_REFUSAL }, { status: 400 });
      if (parentId !== null) {
        const parent = await prisma.file.findUnique({ where: { id: parentId }, select: { isFolder: true } });
        if (!parent?.isFolder) return NextResponse.json({ error: "Destination folder not found" }, { status: 404 });
        const above = await ancestorIds(parentId);
        const into = rows.find((r) => above.has(r.id));
        if (into) return NextResponse.json({ error: `Can't move "${into.name}" into itself` }, { status: 400 });
      }

      const moving = rows.filter((r) => r.parentId !== parentId);
      const names = moving.map((r) => r.name);
      const dupe = names.find((n: string, i: number) => names.indexOf(n) !== i);
      if (dupe) return NextResponse.json({ error: `Two selected items are both called "${dupe}"` }, { status: 409 });
      const clash = await prisma.file.findFirst({
        where: { parentId, name: { in: names }, id: { notIn: ids } },
        select: { name: true },
      });
      if (clash) return NextResponse.json({ error: `"${clash.name}" already exists in the destination` }, { status: 409 });

      await prisma.$transaction(moving.map((r) => prisma.file.update({ where: { id: r.id }, data: { parentId } })));
      return NextResponse.json({ moved: moving.length });
    }
    default:
      return NextResponse.json({ error: "action must be delete, move, protect or unprotect" }, { status: 400 });
  }
}
