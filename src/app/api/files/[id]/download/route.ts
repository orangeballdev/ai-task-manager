import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { serveFileRow } from "@/lib/file-download";
import { isAgentToolEntryId } from "@/lib/file-tree";
import { serveAgentToolFile } from "@/lib/agent-tool-entries";
import { recordFileAccess } from "@/lib/file-access";

// GET /api/files/[id]/download — serves File.content/blob as before; File.diskPath files are
// streamed off disk with HTTP Range support (so a video player can seek without downloading the
// whole file) instead of being read into memory. `?inline=1` asks for Content-Disposition: inline
// (e.g. to preview in a <video>/<img> tag) instead of the default download prompt. Files →
// Agent tools files (reference files and folders, approved agent downloads) are served the same way.
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const inline = req.nextUrl.searchParams.get("inline") === "1";
  if (isAgentToolEntryId(id)) {
    return (await serveAgentToolFile(req, prisma, id, { inline })) ?? NextResponse.json({ error: "File not found" }, { status: 404 });
  }
  const file = await prisma.file.findUnique({ where: { id } });
  if (!file || file.isFolder) {
    return NextResponse.json({ error: "File not found" }, { status: 404 });
  }
  void recordFileAccess(prisma, [file.id], "user");
  return serveFileRow(req, file, { inline });
}
