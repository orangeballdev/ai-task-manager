import { NextRequest, NextResponse } from "next/server";
import { authenticateApiRequest, apiError } from "@/lib/api-auth";
import { createUpload, SUGGESTED_UPLOAD_CHUNK_BYTES } from "@/lib/local-uploads";
import { requestOrigin } from "@/lib/request-origin";

// Public API — start a chunked upload of a task input file (POST { name, size }).
// The response carries an upload token for /api/v1/uploads/{id}, so the bytes can be
// sent by a script that doesn't hold the API key. Attach the finished file to a task
// with `storageInputs: [response.storageInput]`. See src/lib/local-uploads.ts.
export async function POST(req: NextRequest) {
  const auth = await authenticateApiRequest(req);
  if (!auth.ok) return auth.response;
  const body = (await req.json().catch(() => null)) as { name?: unknown; size?: unknown } | null;
  const r = await createUpload(body?.name, body?.size, { withToken: true });
  if (!r.ok) return apiError(r.status, r.error, "invalid_upload");
  const { id, name, size, uploadToken, tokenExpiresAt } = r.value;
  return NextResponse.json(
    {
      id,
      name,
      size,
      uploadUrl: `${requestOrigin(req)}/api/v1/uploads/${id}`,
      uploadToken,
      tokenExpiresAt,
      chunkSize: SUGGESTED_UPLOAD_CHUNK_BYTES,
      storageInput: { local: [{ id, name, size }] },
    },
    { status: 201 },
  );
}
