import { NextRequest, NextResponse } from "next/server";
import { findSession } from "@/lib/auth/session";
import { SESSION_COOKIE } from "@/lib/auth/policy";
import { pinRecentTask, unpinRecentTask, type RecentResult } from "@/lib/recent-store";

// Home's Recent grid: pin / unpin a task for the signed-in user (the shared "local" profile
// while sign-in is off). Same service layer (src/lib/recent-store.ts) as
// /api/v1/recent/{taskId}/pin and the MCP pin_item / unpin_item tools.

function respond<T>(result: RecentResult<T>): NextResponse {
  if (!result.ok) return NextResponse.json({ error: result.message, code: result.code }, { status: result.status });
  return NextResponse.json(result.value);
}

async function userId(req: NextRequest): Promise<string | null> {
  return (await findSession(req.cookies.get(SESSION_COOKIE)?.value))?.user.id ?? null;
}

type Params = { params: Promise<{ taskId: string }> };

export async function POST(req: NextRequest, { params }: Params) {
  const { taskId } = await params;
  return respond(await pinRecentTask(await userId(req), taskId));
}

export async function DELETE(req: NextRequest, { params }: Params) {
  const { taskId } = await params;
  return respond(await unpinRecentTask(await userId(req), taskId));
}
