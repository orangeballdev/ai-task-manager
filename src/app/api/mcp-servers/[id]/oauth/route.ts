import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { toPublicMcpServer } from "@/lib/mcp-servers";
import { disconnectOAuth, startOAuthSignIn } from "@/lib/mcp-server-oauth-runtime";
import { requestOrigin } from "@/lib/request-origin";

export const runtime = "nodejs";

/**
 * Start an OAuth sign-in for a remote MCP server: returns the authorization URL
 * the browser should go to. The provider sends it back to
 * /api/mcp-servers/oauth/callback, which stores the tokens.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const exists = await prisma.mcpServer.findUnique({ where: { id }, select: { id: true } });
  if (!exists) return NextResponse.json({ error: "Not found" }, { status: 404 });
  try {
    return NextResponse.json(await startOAuthSignIn(id, requestOrigin(req)));
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Couldn't start the sign-in" }, { status: 400 });
  }
}

/** Sign out: forget the stored tokens. Tasks run without this server until it's signed in again. */
export async function DELETE(_: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const exists = await prisma.mcpServer.findUnique({ where: { id }, select: { id: true } });
  if (!exists) return NextResponse.json({ error: "Not found" }, { status: 404 });
  await disconnectOAuth(id);
  const row = await prisma.mcpServer.findUniqueOrThrow({ where: { id } });
  return NextResponse.json(toPublicMcpServer(row));
}
