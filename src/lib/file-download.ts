// Streams a Files-section row or a file on disk as an HTTP download, with Range support so a
// video player can seek (and curl can resume) without the whole file in memory. Shared by
// GET /api/files/[id]/download (UI) and GET /api/v1/downloads/[token] (signed links).
import { NextRequest, NextResponse } from "next/server";
import fs from "fs";
import { Readable } from "stream";
import { resolveTaskFilePath } from "@/lib/task-files";
import { contentTypeFor } from "@/lib/storage";
import { documentSecurityHeaders } from "@/lib/html-preview";

export interface DownloadableFile {
  name: string;
  isFolder: boolean;
  content: string | null;
  blob: Uint8Array | null;
  mimeType: string | null;
  diskPath: string | null;
}

function disposition(name: string, inline: boolean): string {
  return `${inline ? "inline" : "attachment"}; filename="${encodeURIComponent(name)}"`;
}

export async function serveDiskFile(
  req: NextRequest,
  absPath: string,
  opts: { name: string; mimeType: string; inline?: boolean },
): Promise<NextResponse> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(absPath);
  } catch {
    return NextResponse.json({ error: "File not found on disk" }, { status: 404 });
  }
  if (!stat.isFile()) return NextResponse.json({ error: "Not a file" }, { status: 404 });

  const total = stat.size;
  const range = req.headers.get("range");
  const baseHeaders: Record<string, string> = {
    "Content-Type": opts.mimeType,
    "Content-Disposition": disposition(opts.name, !!opts.inline),
    "Accept-Ranges": "bytes",
    ...documentSecurityHeaders(opts.mimeType),
  };

  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!match || (!match[1] && !match[2])) {
      return new NextResponse(null, { status: 416, headers: { "Content-Range": `bytes */${total}` } });
    }
    const start = match[1] ? parseInt(match[1], 10) : total - parseInt(match[2], 10);
    const end = match[2] && match[1] ? Math.min(parseInt(match[2], 10), total - 1) : total - 1;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || end >= total) {
      return new NextResponse(null, { status: 416, headers: { "Content-Range": `bytes */${total}` } });
    }
    const webStream = Readable.toWeb(fs.createReadStream(absPath, { start, end })) as unknown as ReadableStream;
    return new NextResponse(webStream, {
      status: 206,
      headers: { ...baseHeaders, "Content-Range": `bytes ${start}-${end}/${total}`, "Content-Length": String(end - start + 1) },
    });
  }

  const webStream = Readable.toWeb(fs.createReadStream(absPath)) as unknown as ReadableStream;
  return new NextResponse(webStream, { headers: { ...baseHeaders, "Content-Length": String(total) } });
}

/** File.content/blob are sent as-is; File.diskPath files are streamed off disk. */
export async function serveFileRow(req: NextRequest, file: DownloadableFile, opts: { inline?: boolean } = {}): Promise<NextResponse> {
  if (file.isFolder) return NextResponse.json({ error: "File not found" }, { status: 404 });
  // Binary rows saved without a real type (older uploads) get one from the extension, so an
  // inline preview (e.g. a PDF in an <iframe>) renders instead of downloading.
  const mimeType = file.mimeType && file.mimeType !== "application/octet-stream"
    ? file.mimeType
    : file.content === null ? contentTypeFor(file.name) : (file.mimeType ?? "text/markdown");

  if (file.diskPath) {
    let absPath: string;
    try {
      absPath = resolveTaskFilePath(file.diskPath);
    } catch {
      return NextResponse.json({ error: "Invalid file path" }, { status: 400 });
    }
    return serveDiskFile(req, absPath, { name: file.name, mimeType, inline: opts.inline });
  }

  const body = file.blob ? Buffer.from(file.blob) : Buffer.from(file.content ?? "", "utf-8");
  return new NextResponse(body, {
    headers: {
      "Content-Type": mimeType,
      "Content-Disposition": disposition(file.name, !!opts.inline),
      "Content-Length": String(body.length),
      ...documentSecurityHeaders(mimeType),
    },
  });
}
