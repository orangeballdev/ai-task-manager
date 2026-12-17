import { NextRequest, NextResponse } from "next/server";
import { authenticateApiRequest, apiError } from "@/lib/api-auth";
import { createUpload, SUGGESTED_UPLOAD_CHUNK_BYTES } from "@/lib/local-uploads";
import { requestOrigin } from "@/lib/request-origin";
import { fileUploadIfDestined, resolveWriteFolder, type FolderRef } from "@/lib/files-write-store";

// Public API — start a chunked upload of a task input file (POST { name, size }).
// The response carries an upload token for /api/v1/uploads/{id}, so the bytes can be
// sent by a script that doesn't hold the API key. Attach the finished file to a task
// with `storageInputs: [response.storageInput]`. See src/lib/local-uploads.ts.
// With `folderPath` or `folderId` the upload is for the Files section instead: it's filed into
// that folder (made if missing) as soon as its last chunk lands (src/lib/files-write-store.ts).
export async function POST(req: NextRequest) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const body = (await req.json().catch(() => null)) as
    | { name?: unknown; size?: unknown; folderId?: unknown; folderPath?: unknown }
    | null;
  let folder: FolderRef | null = null;
  if (body && (body.folderId !== undefined || body.folderPath !== undefined)) {
    const f = await resolveWriteFolder({ folderId: body.folderId, folderPath: body.folderPath });
    if (!f.ok) return apiError(f.status, f.error, "invalid_folder");
    folder = f.value;
  }
  const r = await createUpload(body?.name, body?.size, { withToken: true, ...(folder && { filesFolderId: folder.id }) });
  if (!r.ok) return apiError(r.status, r.error, "invalid_upload");
  const { id, name, size, uploadToken, tokenExpiresAt } = r.value;
  // An empty file is complete as soon as it exists.
  const file = folder && size === 0 ? await fileUploadIfDestined(id) : null;
  return NextResponse.json(
    {
      id,
      name,
      size,
      uploadUrl: `${requestOrigin(req)}/api/v1/uploads/${id}`,
      uploadToken,
      tokenExpiresAt,
      chunkSize: SUGGESTED_UPLOAD_CHUNK_BYTES,
      ...(folder ? { folder, ...(file && { file }) } : { storageInput: { local: [{ id, name, size }] } }),
    },
    { status: 201 },
  );
}
