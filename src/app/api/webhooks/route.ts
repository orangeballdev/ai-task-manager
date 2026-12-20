import { NextRequest, NextResponse } from "next/server";
import { currentUserId } from "@/lib/webhooks-store";
import { createWebhook, listWebhooks, publicWebhook } from "@/lib/webhook-service";

// Lists only the signed-in account's webhooks (plus unowned ones) — see src/lib/webhook-ids.ts.
export async function GET() {
  try {
    const webhooks = await listWebhooks(await currentUserId());
    return NextResponse.json(webhooks.map((w) => publicWebhook(w)));
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) return NextResponse.json({ error: "Request body must be a JSON object." }, { status: 400 });
    const result = await createWebhook(body as Record<string, unknown>, await currentUserId());
    if (!result.ok) return NextResponse.json({ error: result.message }, { status: result.status });
    return NextResponse.json(publicWebhook(result.value), { status: 201 });
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 });
  }
}
