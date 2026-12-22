import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { generateMcpToken, isMcpAccess } from "@/lib/mcp/tokens";
import { findSession } from "@/lib/auth/session";
import { SESSION_COOKIE } from "@/lib/auth/policy";

// Internal (UI-only, like the rest of src/app/api/*) CRUD for MCP access tokens,
// managed from Settings -> MCP. The tokens authenticate MCP clients against /api/mcp.
// OAuth grants (src/lib/mcp/oauth.ts) are McpToken rows too; `oauthClientId` marks them and
// `refreshExpiresAt` is when the client must sign in again unless it keeps refreshing.
const SELECT = {
  id: true,
  name: true,
  keyPrefix: true,
  access: true,
  lastUsedAt: true,
  createdAt: true,
  oauthClientId: true,
  refreshExpiresAt: true,
} as const;

export async function GET() {
  // Per-run tokens the worker mints for task runs (taskId set) are internal and short-lived.
  const tokens = await prisma.mcpToken.findMany({ where: { taskId: null }, orderBy: { createdAt: "desc" }, select: SELECT });
  return NextResponse.json(tokens);
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => ({}));
  const name = typeof body.name === "string" ? body.name.trim() : "";
  if (!name) return NextResponse.json({ error: "name is required" }, { status: 400 });
  const access = body.access ?? "read";
  if (!isMcpAccess(access)) {
    return NextResponse.json({ error: "access must be 'read' or 'write'" }, { status: 400 });
  }

  const { token, keyHash, keyPrefix } = generateMcpToken();
  // The token acts for the account that created it (null while signed out with sign-in off):
  // its chat tools (list_chats, get_chat, send_chat_message) reach that account's chats.
  const createdByUserId = (await findSession(req.cookies.get(SESSION_COOKIE)?.value))?.user.id ?? null;
  const record = await prisma.mcpToken.create({ data: { name, keyHash, keyPrefix, access, createdByUserId }, select: SELECT });

  // The plaintext token is returned exactly once; only its hash is stored.
  return NextResponse.json({ ...record, token }, { status: 201 });
}
