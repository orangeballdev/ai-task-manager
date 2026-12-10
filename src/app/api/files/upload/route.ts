import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { randomUUID } from "crypto";
import path from "path";
import { AGENT_TOOLS_FOLDER_ID, VIRTUAL_FOLDER_REFUSAL, agentToolEntryId, isAgentToolEntryId, isVirtualFolderId } from "@/lib/file-tree";
import { addAgentToolFileFromUploads } from "@/lib/agent-tool-files-store";
import { findAgentToolEntry } from "@/lib/agent-tool-entries";
import { claimUpload, getUploadStatus } from "@/lib/local-uploads";
import { contentTypeFor } from "@/lib/storage";
import { getTaskFilesDir } from "@/lib/task-files";

// Multipart uploads are kept in the DB (File.blob): small files only — the proxy buffers just
// 10 MB of a request body anyway.
const MAX_FILE_SIZE = 50 * 1024 * 1024; // 50 MB

/** `name`, or "name (2).ext", … — the first one not taken in the folder. */
async function freeName(parentId: string | null, name: string): Promise<string> {
  let destName = name;
  let counter = 1;
  while (await prisma.file.findFirst({ where: { parentId, name: destName } })) {
    const dot = name.lastIndexOf(".");
    destName = dot === -1
      ? `${name} (${counter})`
      : `${name.slice(0, dot)} (${counter})${name.slice(dot)}`;
    counter++;
  }
  return destName;
}

// POST /api/files/upload?parentId=<id> — upload one or more files into a folder (root if omitted).
// Either multipart `file` fields (small files, stored in the DB), or JSON `{ uploadIds }`: files
// the browser already sent in chunks to /api/uploads (src/lib/chunked-upload-client.ts), any
// size or type. Those are moved onto disk under the task-files dir and served from
// File.diskPath, streamed with range support — never loaded into memory or the DB.
//
// POST /api/files/upload?parentId=agent-tools — JSON `{ files: [{ uploadId, path }], description?,
// workloads?, name? }`: one reference file, or one folder (every path under the same top-level
// folder, e.g. "bj-kit/scripts/reels/reel_link_av.py"), added to Files → Agent tools for agents
// to use (src/lib/agent-tool-files.ts). `workloads` null/omitted = every workload.
export async function POST(req: NextRequest) {
  const url = new URL(req.url);
  const parentId = url.searchParams.get("parentId") || null;

  if (parentId === AGENT_TOOLS_FOLDER_ID) {
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return NextResponse.json({ error: "Body must be JSON: { files: [{ uploadId, path }], description, workloads }." }, { status: 400 });
    const r = await addAgentToolFileFromUploads(prisma, body);
    if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
    const entry = await findAgentToolEntry(prisma, agentToolEntryId("file", r.value.id));
    return NextResponse.json({ files: entry ? [entry] : [] }, { status: 201 });
  }
  if (isVirtualFolderId(parentId) || isAgentToolEntryId(parentId)) {
    return NextResponse.json({ error: VIRTUAL_FOLDER_REFUSAL }, { status: 400 });
  }
  if (parentId) {
    const parent = await prisma.file.findUnique({ where: { id: parentId } });
    if (!parent || !parent.isFolder) {
      return NextResponse.json({ error: "Destination folder not found" }, { status: 404 });
    }
  }

  if (req.headers.get("content-type")?.includes("application/json")) {
    const body = (await req.json().catch(() => null)) as { uploadIds?: unknown } | null;
    const ids = Array.isArray(body?.uploadIds) ? body.uploadIds.filter((x): x is string => typeof x === "string") : [];
    if (!ids.length) return NextResponse.json({ error: "No uploadIds provided" }, { status: 400 });
    const created = [];
    for (const uploadId of ids) {
      const status = await getUploadStatus(uploadId);
      if (!status) return NextResponse.json({ error: "Upload not found." }, { status: 404 });
      const diskPath = path.posix.join("uploads", randomUUID(), status.name);
      const r = await claimUpload(uploadId, path.join(getTaskFilesDir(), diskPath));
      if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
      const record = await prisma.file.create({
        data: {
          name: await freeName(parentId, r.value.name),
          parentId,
          diskPath,
          mimeType: contentTypeFor(r.value.name),
          size: r.value.size,
        },
        select: { id: true, name: true, size: true, mimeType: true },
      });
      created.push(record);
    }
    return NextResponse.json({ files: created });
  }

  const formData = await req.formData();
  const files = formData.getAll("file") as File[];
  if (!files.length) {
    return NextResponse.json({ error: "No files provided" }, { status: 400 });
  }

  const created = [];
  for (const file of files) {
    if (file.size > MAX_FILE_SIZE) {
      return NextResponse.json(
        { error: `File ${file.name} exceeds 50 MB limit` },
        { status: 400 },
      );
    }

    const destName = await freeName(parentId, file.name);

    const buffer = Buffer.from(await file.arrayBuffer());
    const record = await prisma.file.create({
      data: {
        name: destName,
        parentId,
        blob: buffer,
        mimeType: file.type || "application/octet-stream",
        size: file.size,
      },
      select: { id: true, name: true, size: true, mimeType: true },
    });
    created.push(record);
  }

  return NextResponse.json({ files: created });
}
