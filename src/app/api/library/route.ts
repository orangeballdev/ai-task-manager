import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { addLibraryFileFromUpload, libraryFilePath, listLibraryFiles } from "@/lib/library-store";
import { parseLibraryWorkloads } from "@/lib/library";

// The Library (Files → Agent tools → Library): files agents can use on any task. See src/lib/library.ts.

/** GET /api/library — every library file, with the absolute path agents see. */
export async function GET() {
  const files = await listLibraryFiles(prisma);
  return NextResponse.json({
    files: files.map((f) => ({ ...f, workloads: parseLibraryWorkloads(f.workloads), path: libraryFilePath(f) })),
  });
}

/**
 * POST /api/library { uploadId, name?, description?, workloads? } — adds a finished chunked
 * upload (POST/PUT /api/uploads) to the library. `workloads` null/omitted = every workload.
 */
export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return NextResponse.json({ error: "Body must be JSON." }, { status: 400 });
  const r = await addLibraryFileFromUpload(prisma, body);
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
  return NextResponse.json({ ...r.value, workloads: parseLibraryWorkloads(r.value.workloads), path: libraryFilePath(r.value) }, { status: 201 });
}
