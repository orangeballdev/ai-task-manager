import { NextRequest, NextResponse } from "next/server";
import { apiError } from "@/lib/api-auth";
import type { WebhookResult } from "@/lib/webhook-service";

export async function readBody(req: NextRequest): Promise<Record<string, unknown> | null> {
  const body = await req.json().catch(() => null);
  return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
}

export function respond<T, U>(result: WebhookResult<T>, map: (v: T) => U, status = 200): NextResponse {
  if (!result.ok) return apiError(result.status, result.message, result.status === 404 ? "not_found" : "invalid_request");
  return NextResponse.json({ data: map(result.value) }, { status });
}

