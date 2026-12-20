import { NextRequest, NextResponse } from "next/server";
import { authenticateApiRequest, apiError } from "@/lib/api-auth";
import { prisma } from "@/lib/db";
import { appendUploadChunk, checkUploadToken, deleteUnusedUpload, getUploadStatus, uploadExists, UPLOAD_TOKEN_PREFIX } from "@/lib/local-uploads";
import { fileUploadIfDestined } from "@/lib/files-write-store";

// Public API — one upload: GET its progress, PUT a chunk at ?offset=N, DELETE it.
// GET and PUT take the API key *or* the upload's own token (tm_upl_…, from POST
// /api/v1/uploads or MCP create_upload/upload_files); DELETE needs the API key. An upload
// started for Files is filed into its folder when complete; the response then carries `file`,
// and the upload itself is gone (404 from then on — the upload scripts read that as "done").

async function authorize(req: NextRequest, id: string, allowUploadToken: boolean): Promise<NextResponse | null> {
  const bearer = /^Bearer\s+(.+)$/i.exec((req.headers.get("authorization") ?? "").trim())?.[1]?.trim() ?? "";
  if (bearer.startsWith(UPLOAD_TOKEN_PREFIX)) {
    if (allowUploadToken && (await checkUploadToken(id, bearer))) return null;
    // The id is a random UUID, so saying it no longer exists gives nothing away.
    if (allowUploadToken && !(await uploadExists(id))) return apiError(404, "Upload not found (finished and filed, or deleted).", "not_found");
    return apiError(401, allowUploadToken ? "Invalid or expired upload token." : "This needs an API key.", "invalid_upload_token");
  }
  const auth = await authenticateApiRequest(req);
  return auth.ok ? null : auth.response;
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const denied = await authorize(req, id, true);
  if (denied) return denied;
  const status = await getUploadStatus(id);
  if (!status) return apiError(404, "Upload not found.", "not_found");
  // Files a complete upload whose filing failed on its last chunk, so re-running a script fixes it.
  const file = status.complete ? await fileUploadIfDestined(id) : null;
  return NextResponse.json(file ? { ...status, file } : status);
}

/** Appends the raw request body at `?offset=N` (must equal the bytes received so far). */
export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const denied = await authorize(req, id, true);
  if (denied) return denied;
  const offset = Number(req.nextUrl.searchParams.get("offset"));
  if (!Number.isInteger(offset) || offset < 0) return apiError(400, "'offset' must be a whole number.", "invalid_offset");
  const r = await appendUploadChunk(id, offset, new Uint8Array(await req.arrayBuffer()));
  if (!r.ok) return apiError(r.status, r.error, r.status === 409 ? "offset_mismatch" : "invalid_chunk");
  const file = r.value.complete ? await fileUploadIfDestined(id) : null;
  return NextResponse.json(file ? { ...r.value, file } : r.value);
}

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const denied = await authorize(req, id, false);
  if (denied) return denied;
  const r = await deleteUnusedUpload(prisma, id);
  if (r === "invalid") return apiError(400, "Invalid upload id.", "invalid_upload");
  if (r === "in_use") return apiError(409, "A task still uses this file; delete or edit the task first.", "upload_in_use");
  return NextResponse.json({ ok: true });
}
