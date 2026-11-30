import { NextRequest, NextResponse } from "next/server";
import { createUpload } from "@/lib/local-uploads";

/** Starts a chunked upload of a task input file: `{ name, size }` → `{ id, name, size }`. See src/lib/local-uploads.ts. */
export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => null)) as { name?: unknown; size?: unknown } | null;
  const r = await createUpload(body?.name, body?.size);
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
  return NextResponse.json(r.value, { status: 201 });
}
