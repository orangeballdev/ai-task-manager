import { NextRequest, NextResponse } from "next/server";
import fs from "fs/promises";
import path from "path";
import { prisma } from "@/lib/db";
import { getWorkspacePath } from "@/lib/workspace";
import { resolveTaskFilePath } from "@/lib/task-files";
import { serveDiskFile } from "@/lib/file-download";
import { contentTypeFor } from "@/lib/storage";

// GET /api/tasks/[id]/files/raw?path=… — streams one workspace file as-is (any type or size,
// with Range support so a <video>/<audio> can seek). The /files/content route only returns
// small text files; this is what lets a reviewer play or download media a team stage wrote
// before approving it, while the task has no Files rows yet. `?inline=1` previews instead of
// prompting a download.
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const filePath = req.nextUrl.searchParams.get("path") ?? "";
  const inline = req.nextUrl.searchParams.get("inline") === "1";
  if (!filePath) return NextResponse.json({ error: "path is required" }, { status: 400 });

  const task = await prisma.task.findUnique({ where: { id }, select: { id: true } });
  if (!task) return NextResponse.json({ error: "Not found" }, { status: 404 });

  let absPath: string;
  try {
    const workspaceRoot = await fs.realpath(getWorkspacePath(id));
    // Resolve symlinks too, so a link the agent left in the workspace can't serve a file outside it.
    absPath = resolveTaskFilePath(await fs.realpath(resolveTaskFilePath(filePath, workspaceRoot)), workspaceRoot);
  } catch {
    return NextResponse.json({ error: "File not found" }, { status: 404 });
  }
  const name = path.basename(absPath);
  return serveDiskFile(req, absPath, { name, mimeType: contentTypeFor(name), inline });
}
