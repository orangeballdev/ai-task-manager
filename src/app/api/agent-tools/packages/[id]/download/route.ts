import { NextRequest, NextResponse } from "next/server";
import path from "path";
import { prisma } from "@/lib/db";
import { AGENT_PACKAGES_SETTING, parseDesiredPackages } from "@/lib/agent-packages";
import { serveDiskFile } from "@/lib/file-download";
import { contentTypeFor } from "@/lib/storage";
import { agentFileDiskPath } from "@/lib/tools-dir";

// GET /api/agent-tools/packages/[id]/download — a file an agent asked for (a `file` entry of
// an approved tool request), streamed from the workers' tools dir with Range support so
// Files → Agent tools can play/preview it. `?inline=1` for <audio>/<video>/<img>.
// pip/npm packages aren't single files, so they 404.
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const row = await prisma.setting.findUnique({ where: { key: AGENT_PACKAGES_SETTING } });
  const pkg = parseDesiredPackages(row?.value)[id];
  // The name was validated as a plain file name on request; basename() is belt and braces.
  if (!pkg || pkg.kind !== "file" || path.basename(pkg.name) !== pkg.name) {
    return NextResponse.json({ error: "File not found." }, { status: 404 });
  }
  return serveDiskFile(req, agentFileDiskPath(pkg.name), {
    name: pkg.name,
    mimeType: contentTypeFor(pkg.name),
    inline: req.nextUrl.searchParams.get("inline") === "1",
  });
}
