import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { toPublicMcpServer, type McpTestResult } from "@/lib/mcp-servers";
import { testMcpServer } from "@/lib/mcp-server-check";
import { configWithAuth } from "@/lib/mcp-server-oauth-runtime";

export const runtime = "nodejs";

/**
 * Test a saved server's connection (initialize → tools/list) and record the
 * result on the row, so the list can show when it last connected. OAuth servers
 * are tested with their stored token (refreshed first if it's about to expire).
 */
export async function POST(_: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const row = await prisma.mcpServer.findUnique({ where: { id } });
  if (!row) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const started = Date.now();
  let result: McpTestResult;
  try {
    result = await testMcpServer(await configWithAuth(row));
  } catch (err) {
    result = { status: "auth_required", message: err instanceof Error ? err.message : String(err), durationMs: Date.now() - started };
  }
  const updated = await prisma.mcpServer.update({
    where: { id },
    data: { lastTestStatus: result.status, lastTestMessage: result.message, lastTestedAt: new Date() },
  });
  return NextResponse.json({ result, server: toPublicMcpServer(updated) });
}
