import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { rowToConfig, toPublicMcpServer } from "@/lib/mcp-servers";
import { testMcpServer } from "@/lib/mcp-server-check";

export const runtime = "nodejs";

/**
 * Test a saved server's connection (initialize → tools/list) and record the
 * result on the row, so the list can show when it last connected.
 */
export async function POST(_: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const row = await prisma.mcpServer.findUnique({ where: { id } });
  if (!row) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const result = await testMcpServer(rowToConfig(row));
  const updated = await prisma.mcpServer.update({
    where: { id },
    data: { lastTestStatus: result.status, lastTestMessage: result.message, lastTestedAt: new Date() },
  });
  return NextResponse.json({ result, server: toPublicMcpServer(updated) });
}
