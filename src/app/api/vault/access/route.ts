import { NextRequest, NextResponse } from "next/server";
import { listVaultAccess } from "@/lib/vault/store";

// GET /api/vault/access?secretId=&taskId=&limit= — the vault's audit log, newest first.
export async function GET(req: NextRequest) {
  const q = req.nextUrl.searchParams;
  const limit = Number(q.get("limit") ?? "100");
  return NextResponse.json(
    await listVaultAccess({ secretId: q.get("secretId") ?? undefined, taskId: q.get("taskId") ?? undefined, limit: Number.isFinite(limit) ? limit : 100 }),
  );
}
