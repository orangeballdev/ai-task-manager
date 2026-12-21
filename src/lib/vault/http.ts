import type { NextRequest } from "next/server";
import { findSession } from "@/lib/auth/session";
import { SESSION_COOKIE } from "@/lib/auth/policy";

/** Who is changing the vault, for the access log. */
export async function vaultActor(req: NextRequest): Promise<{ userId: string | null; via: string }> {
  const userId = (await findSession(req.cookies.get(SESSION_COOKIE)?.value))?.user.id ?? null;
  return { userId, via: "Settings" };
}
