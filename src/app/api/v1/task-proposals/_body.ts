import type { NextRequest } from "next/server";

/** Parse an optional JSON object body ("" = {}), or null when it isn't one. */
export async function readJsonObject(req: NextRequest): Promise<Record<string, unknown> | null> {
  const raw = await req.text();
  if (!raw.trim()) return {};
  try {
    const body = JSON.parse(raw);
    return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
