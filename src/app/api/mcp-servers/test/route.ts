import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { rowToConfig, validateMcpServerInput, type McpServerRow } from "@/lib/mcp-servers";
import { testMcpServer } from "@/lib/mcp-server-check";

export const runtime = "nodejs";

/**
 * Test an unsaved server config from the add/edit form. Pass `id` when editing so
 * masked env/header values are filled in from the stored server. Nothing is saved.
 */
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  let existing: McpServerRow | undefined;
  if (body && typeof body === "object" && typeof (body as { id?: unknown }).id === "string") {
    existing = (await prisma.mcpServer.findUnique({ where: { id: (body as { id: string }).id } })) ?? undefined;
    if (!existing) return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  const parsed = validateMcpServerInput(body, existing);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
  const now = new Date();
  const result = await testMcpServer(rowToConfig({ ...parsed.data, id: existing?.id ?? "unsaved", createdAt: now, updatedAt: now }));
  return NextResponse.json({ result });
}
