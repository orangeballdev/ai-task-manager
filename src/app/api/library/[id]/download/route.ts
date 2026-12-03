import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { libraryFilePath } from "@/lib/library-store";
import { serveDiskFile } from "@/lib/file-download";
import { contentTypeFor } from "@/lib/storage";

// GET /api/library/[id]/download — a Library file's bytes, with Range support so Files →
// Agent tools can play/preview it like any other file. `?inline=1` for <audio>/<video>/<img>.
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const file = await prisma.libraryFile.findUnique({ where: { id } });
  if (!file) return NextResponse.json({ error: "Library file not found." }, { status: 404 });
  return serveDiskFile(req, libraryFilePath(file), {
    name: file.name,
    mimeType: contentTypeFor(file.name),
    inline: req.nextUrl.searchParams.get("inline") === "1",
  });
}
