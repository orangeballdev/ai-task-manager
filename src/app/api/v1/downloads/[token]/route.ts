import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { verifyDownloadToken, downloadFileName } from "@/lib/download-links";
import { getDownloadSecret } from "@/lib/download-links-runtime";
import { serveDiskFile, serveFileRow } from "@/lib/file-download";
import { resolveRealWorkspacePath } from "@/lib/api-v1-files";
import { contentTypeFor } from "@/lib/storage";
import { recordFileAccess } from "@/lib/file-access";
import { isAgentToolEntryId } from "@/lib/file-tree";
import { serveAgentToolFile } from "@/lib/agent-tool-entries";
import { SKILL_FILE_DOWNLOAD_PREFIX, isSkillFileDownloadId } from "@/lib/skill-files";
import { serveSkillFile } from "@/lib/skill-files-store";

// GET /api/v1/downloads/<token> — a signed, expiring link to one task output file, minted by
// MCP get_download_url (src/lib/download-links-runtime.ts). The token is the credential: no
// API key or session, so a plain `curl -o file <url>` works. It grants exactly the one
// Files-section row (or Files → Agent tools file, or skill attachment) or workspace file it names until it expires (an hour). Range requests are
// supported, so `curl -C -` can resume a large file.
export async function GET(req: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const target = verifyDownloadToken(token, await getDownloadSecret());
  if (!target) {
    return NextResponse.json(
      { error: { message: "This download link is invalid or has expired. Ask for a new one with get_download_url.", code: "invalid_download_link" } },
      { status: 401 },
    );
  }

  if (target.kind === "file" && isAgentToolEntryId(target.fileId)) {
    // A Library file or an approved downloaded file (Files → Agent tools).
    const res = await serveAgentToolFile(req, prisma, target.fileId, {});
    return res ?? NextResponse.json({ error: { message: "File not found.", code: "not_found" } }, { status: 404 });
  }
  if (target.kind === "file" && isSkillFileDownloadId(target.fileId)) {
    // A file attached to a skill (MCP get_skill_file).
    const res = await serveSkillFile(req, target.fileId.slice(SKILL_FILE_DOWNLOAD_PREFIX.length));
    return res ?? NextResponse.json({ error: { message: "File not found.", code: "not_found" } }, { status: 404 });
  }
  if (target.kind === "file") {
    const file = await prisma.file.findUnique({ where: { id: target.fileId } });
    if (!file || file.isFolder) return NextResponse.json({ error: { message: "File not found.", code: "not_found" } }, { status: 404 });
    void recordFileAccess(prisma, [file.id], "user");
    return serveFileRow(req, file);
  }

  // Re-resolved on every request: the workspace may have changed since the link was minted.
  const abs = await resolveRealWorkspacePath(target.taskId, target.path);
  if (!abs) return NextResponse.json({ error: { message: "File not found.", code: "not_found" } }, { status: 404 });
  const name = downloadFileName(target.path);
  return serveDiskFile(req, abs, { name, mimeType: contentTypeFor(name) });
}
