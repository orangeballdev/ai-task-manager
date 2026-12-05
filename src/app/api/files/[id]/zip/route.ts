import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { isAgentToolEntryId, isVirtualFolderId } from "@/lib/file-tree";
import { zipFileName } from "@/lib/folder-zip";
import { streamFolderZip } from "@/lib/folder-zip-runtime";
import { recordFileAccess } from "@/lib/file-access";

// GET /api/files/[id]/zip — Files → "Download as ZIP": the folder and everything in it, streamed
// as a ZIP (src/lib/folder-zip.ts) so large outputs never sit in memory. Only real File folders:
// the virtual folders (Task outputs, Agent tools) and Agent tools items are refused.
export async function GET(_: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (isVirtualFolderId(id) || isAgentToolEntryId(id)) {
    return NextResponse.json({ error: "This folder can't be downloaded as a ZIP" }, { status: 400 });
  }
  const folder = await prisma.file.findUnique({ where: { id }, select: { id: true, name: true, isFolder: true, updatedAt: true } });
  if (!folder || !folder.isFolder) {
    return NextResponse.json({ error: "Folder not found" }, { status: 404 });
  }
  const body = streamFolderZip(prisma, folder, (fileIds) => {
    void recordFileAccess(prisma, fileIds, "user");
  });
  return new NextResponse(body, {
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="${encodeURIComponent(zipFileName(folder.name))}"`,
      "Cache-Control": "no-store",
    },
  });
}
