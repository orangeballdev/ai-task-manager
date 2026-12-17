import { NextRequest, NextResponse } from "next/server";
import { authenticateApiRequest, apiError } from "@/lib/api-auth";
import { listFolder, resolveFilesTarget } from "@/lib/files-browse-store";
import { fileUploads, resolveWriteFolder } from "@/lib/files-write-store";
import { deleteFilesTarget, moveFilesTarget } from "@/lib/files-manage-store";
import { MAX_BULK_FILES } from "@/lib/files-write";
import { MAX_LIST_LIMIT, DEFAULT_LIST_LIMIT, pageOf } from "@/lib/files-browse";

// Public API — the Files section (src/lib/files-browse-store.ts, files-write-store.ts).
// GET lists a folder; POST files finished uploads (POST /api/v1/uploads without a folder)
// into a folder. To upload straight into a folder, pass folderPath to POST /api/v1/uploads.
// DELETE deletes a file or folder (empty unless recursive=true; never protected or system
// items) and PATCH renames/moves one — src/lib/files-manage-store.ts, shared with MCP.

export async function GET(req: NextRequest) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const q = req.nextUrl.searchParams;
  const t = await resolveFilesTarget({ id: q.get("id") ?? undefined, path: q.get("path") ?? undefined });
  if (!t.ok) return apiError(404, t.error, "not_found");
  const r = await listFolder(t.value, false);
  if (!r.ok) return apiError(400, r.error, "not_a_folder");
  const limit = Math.min(MAX_LIST_LIMIT, Math.max(1, Number(q.get("limit")) || DEFAULT_LIST_LIMIT));
  const offset = Math.max(0, Math.floor(Number(q.get("offset")) || 0));
  return NextResponse.json({ path: t.value.path, ...pageOf(r.value.entries, { limit, offset }) });
}

export async function POST(req: NextRequest) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const body = (await req.json().catch(() => null)) as { uploadIds?: unknown; folderId?: unknown; folderPath?: unknown } | null;
  const ids = Array.isArray(body?.uploadIds) ? body.uploadIds.filter((x): x is string => typeof x === "string") : [];
  if (!ids.length) return apiError(400, "'uploadIds' must be a non-empty array of upload ids.", "invalid_request");
  if (ids.length > MAX_BULK_FILES) return apiError(400, `At most ${MAX_BULK_FILES} uploads per request.`, "invalid_request");
  const folder = await resolveWriteFolder({ folderId: body?.folderId, folderPath: body?.folderPath });
  if (!folder.ok) return apiError(folder.status, folder.error, "invalid_folder");
  const r = await fileUploads(ids, folder.value.id);
  if (!r.ok) return apiError(r.status, r.error, r.status === 409 ? "upload_incomplete" : "not_found");
  return NextResponse.json({ folder: folder.value, files: r.value }, { status: 201 });
}

function errorCode(status: number): string {
  return status === 404 ? "not_found" : status === 409 ? "conflict" : "invalid_request";
}

export async function DELETE(req: NextRequest) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const q = req.nextUrl.searchParams;
  const id = q.get("id") ?? undefined;
  const path = q.get("path") ?? undefined;
  if (!id?.trim() && !path?.trim()) return apiError(400, "Give an 'id' or a 'path' query parameter.", "invalid_request");
  const t = await resolveFilesTarget({ id, path });
  if (!t.ok) return apiError(404, t.error, "not_found");
  const r = await deleteFilesTarget(t.value, { recursive: q.get("recursive") === "true" });
  if (!r.ok) return apiError(r.status, r.error, errorCode(r.status));
  return NextResponse.json(r.value);
}

export async function PATCH(req: NextRequest) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const body = (await req.json().catch(() => null)) as
    | { id?: unknown; path?: unknown; name?: unknown; toFolderId?: unknown; toFolderPath?: unknown }
    | null;
  const id = typeof body?.id === "string" ? body.id : undefined;
  const path = typeof body?.path === "string" ? body.path : undefined;
  if (!id?.trim() && !path?.trim()) return apiError(400, "Give an 'id' or a 'path'.", "invalid_request");
  const t = await resolveFilesTarget({ id, path });
  if (!t.ok) return apiError(404, t.error, "not_found");
  const r = await moveFilesTarget(t.value, { name: body?.name, toFolderId: body?.toFolderId, toFolderPath: body?.toFolderPath });
  if (!r.ok) return apiError(r.status, r.error, errorCode(r.status));
  return NextResponse.json(r.value);
}
