import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { oauthSessionInvalidated, rowToConfig, validateMcpServerInput, type McpServerRow } from "@/lib/mcp-servers";
import { testMcpServer } from "@/lib/mcp-server-check";
import { getOAuthAccessToken } from "@/lib/mcp-server-oauth-runtime";
import { withBearer } from "@/lib/mcp-server-oauth";
import type { McpServer } from "@/generated/prisma/client";

export const runtime = "nodejs";

/**
 * Test an unsaved server config from the add/edit form. Pass `id` when editing so
 * masked env/header values are filled in from the stored server. Nothing is saved.
 * An OAuth server uses its stored sign-in, as long as the form doesn't change
 * which server or client it is (then it has to be saved and signed in again).
 */
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  let existing: McpServer | undefined;
  if (body && typeof body === "object" && typeof (body as { id?: unknown }).id === "string") {
    existing = (await prisma.mcpServer.findUnique({ where: { id: (body as { id: string }).id } })) ?? undefined;
    if (!existing) return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  const parsed = validateMcpServerInput(body, existing as McpServerRow | undefined);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
  const now = new Date();
  const config = rowToConfig({ ...parsed.data, id: existing?.id ?? "unsaved", createdAt: now, updatedAt: now });
  if (parsed.data.authType === "oauth") {
    const started = Date.now();
    const authRequired = (message: string) =>
      NextResponse.json({ result: { status: "auth_required", message, durationMs: Date.now() - started } });
    if (!existing || oauthSessionInvalidated(existing, parsed.data)) {
      return authRequired("Save the server, then use Sign in to connect it with OAuth.");
    }
    try {
      config.headers = withBearer(config.headers, await getOAuthAccessToken(existing));
    } catch (err) {
      return authRequired(err instanceof Error ? err.message : String(err));
    }
  }
  const result = await testMcpServer(config);
  return NextResponse.json({ result });
}
