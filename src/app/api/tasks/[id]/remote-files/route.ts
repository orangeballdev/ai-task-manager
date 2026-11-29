import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { bucketConsoleUrl, isVideoName, parseRemoteOutputs, s3Uri } from "@/lib/storage";
import { presignDownloadUrl } from "@/lib/storage-runtime";

// GET /api/tasks/[id]/remote-files
//   - no query: lists the task's remote output manifest, with s3Uri/consoleUrl per file.
//   - ?path=<rel>: 302-redirects (or, with ?json=1, returns { url }) to a short-lived presigned
//     URL for that one file — never exposes the connection's own credentials.
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const task = await prisma.task.findUnique({ where: { id }, select: { remoteOutputs: true } });
  if (!task) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const manifest = parseRemoteOutputs(task.remoteOutputs);
  if (!manifest) return NextResponse.json({ files: [] });

  const conn = manifest.connectionId
    ? await prisma.storageConnection.findUnique({ where: { id: manifest.connectionId } })
    : null;

  const relPath = req.nextUrl.searchParams.get("path");
  if (relPath) {
    const file = manifest.files.find((f) => f.path === relPath);
    if (!file) return NextResponse.json({ error: "File not found in remote outputs" }, { status: 404 });
    if (!conn) return NextResponse.json({ error: "The storage connection for this output no longer exists" }, { status: 404 });

    const inline = isVideoName(file.path) || /^image\//.test(file.contentType ?? "");
    let url: string;
    try {
      url = await presignDownloadUrl(conn, file.key, { filename: file.path.split("/").pop(), inline });
    } catch (err) {
      return NextResponse.json({ error: err instanceof Error ? err.message : "Failed to presign download URL" }, { status: 502 });
    }

    if (req.nextUrl.searchParams.get("json") === "1") return NextResponse.json({ url });
    return NextResponse.redirect(url, 302);
  }

  const files = manifest.files.map((f) => ({
    ...f,
    s3Uri: s3Uri(manifest.bucket, f.key),
    consoleUrl: conn ? bucketConsoleUrl(conn, f.key) : null,
  }));

  return NextResponse.json({
    connectionId: manifest.connectionId,
    connectionName: manifest.connectionName ?? conn?.name ?? null,
    bucket: manifest.bucket,
    prefix: manifest.prefix,
    uploadedAt: manifest.uploadedAt,
    files,
  });
}
