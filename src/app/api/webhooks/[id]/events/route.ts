import { NextRequest, NextResponse } from "next/server";
import { currentUserId } from "@/lib/webhooks-store";
import { listWebhookEvents, publicWebhookEvent } from "@/lib/webhook-service";

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const result = await listWebhookEvents(id, await currentUserId());
    if (!result.ok) return NextResponse.json({ error: result.message }, { status: result.status });
    return NextResponse.json(result.value.map(publicWebhookEvent));
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 });
  }
}
