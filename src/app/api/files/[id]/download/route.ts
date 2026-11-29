import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { serveFileRow } from "@/lib/file-download";

// GET /api/files/[id]/download — serves File.content/blob as before; File.diskPath files are
// streamed off disk with HTTP Range support (so a video player can seek without downloading the
// whole file) instead of being read into memory. `?inline=1` asks for Content-Disposition: inline
// (e.g. to preview in a <video>/<img> tag) instead of the default download prompt.
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const file = await prisma.file.findUnique({ where: { id } });
  if (!file || file.isFolder) {
    return NextResponse.json({ error: "File not found" }, { status: 404 });
  }
  return serveFileRow(req, file, { inline: req.nextUrl.searchParams.get("inline") === "1" });
}
