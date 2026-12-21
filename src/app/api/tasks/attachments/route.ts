import { NextRequest, NextResponse } from "next/server";
import path from "path";
import fs from "fs";
import { randomUUID } from "crypto";
import { getAttachmentsDir } from "@/lib/attachments";
import { claimUpload, getUploadStatus } from "@/lib/local-uploads";
import { contentTypeFor } from "@/lib/storage";

// Task attachments: files of any type copied into the agent's workspace (the root, or the
// task's attachments folder). Two ways in:
//  - JSON `{ uploadIds: [...] }`: files sent first in chunks to /api/uploads (what the UI
//    does, so videos and other large files get past the proxy's 10 MB request buffer);
//    each finished upload is moved into the attachments dir.
//  - multipart `file` fields: small files in one request (≤ 10 MB in all).

/**
 * The attachment's on-disk name: a fresh id plus the original extension (`.bin` when it has
 * no sane one). Always `<uuid>.<ext>`: that's what the orphan sweep (isAttachmentFileName)
 * and task-delete cleanup recognise as an attachment.
 */
function storedName(name: string): string {
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot + 1) : "";
  return `${randomUUID()}.${/^[A-Za-z0-9]{1,10}$/.test(ext) ? ext : "bin"}`;
}

type Attachment = { id: string; name: string; path: string; mimeType: string; size: number };

export async function POST(req: NextRequest) {
  const ATTACHMENTS_DIR = getAttachmentsDir();
  try {
    if (req.headers.get("content-type")?.includes("application/json")) {
      const body = (await req.json().catch(() => null)) as { uploadIds?: unknown } | null;
      const ids = Array.isArray(body?.uploadIds) ? body.uploadIds.filter((x): x is string => typeof x === "string") : [];
      if (!ids.length) return NextResponse.json({ error: "No uploadIds provided" }, { status: 400 });
      const results: Attachment[] = [];
      for (const uploadId of ids) {
        const status = await getUploadStatus(uploadId);
        if (!status) return NextResponse.json({ error: "Upload not found." }, { status: 404 });
        const filePath = path.join(/*turbopackIgnore: true*/ ATTACHMENTS_DIR, storedName(status.name));
        const r = await claimUpload(uploadId, filePath);
        if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
        results.push({ id: path.basename(filePath).split(".")[0], name: r.value.name, path: filePath, mimeType: contentTypeFor(r.value.name), size: r.value.size });
      }
      return NextResponse.json({ attachments: results });
    }

    const formData = await req.formData();
    const files = formData.getAll("file") as File[];

    if (!files.length) {
      return NextResponse.json({ error: "No files provided" }, { status: 400 });
    }

    if (!fs.existsSync(ATTACHMENTS_DIR)) {
      fs.mkdirSync(ATTACHMENTS_DIR, { recursive: true });
    }

    const results: Attachment[] = [];

    for (const file of files) {
      const filename = storedName(file.name);
      const filePath = path.join(/*turbopackIgnore: true*/ ATTACHMENTS_DIR, filename);

      const buffer = Buffer.from(await file.arrayBuffer());
      fs.writeFileSync(filePath, buffer);

      results.push({
        id: filename.split(".")[0],
        name: file.name,
        path: filePath,
        mimeType: file.type || contentTypeFor(file.name),
        size: file.size,
      });
    }

    return NextResponse.json({ attachments: results });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  const ATTACHMENTS_DIR = getAttachmentsDir();
  try {
    const { filePath } = await req.json() as { filePath: string };
    // Security: only allow deleting from the attachments directory
    const resolved = path.resolve(filePath);
    if (!resolved.startsWith(ATTACHMENTS_DIR + path.sep)) {
      return NextResponse.json({ error: "Invalid path" }, { status: 400 });
    }
    if (fs.existsSync(resolved)) {
      fs.unlinkSync(resolved);
    }
    return NextResponse.json({ ok: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
