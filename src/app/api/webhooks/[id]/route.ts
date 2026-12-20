import { NextRequest, NextResponse } from "next/server";
import { currentUserId, findManageableWebhook } from "@/lib/webhooks-store";
import { deleteWebhook, publicWebhook, updateWebhook } from "@/lib/webhook-service";

// Another account's webhook answers 404, exactly like a missing one.

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const webhook = await findManageableWebhook(id, await currentUserId());
    if (!webhook) return NextResponse.json({ error: "Not found" }, { status: 404 });
    return NextResponse.json(publicWebhook(webhook));
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 });
  }
}

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) return NextResponse.json({ error: "Request body must be a JSON object." }, { status: 400 });
    const result = await updateWebhook(id, body as Record<string, unknown>, await currentUserId());
    if (!result.ok) return NextResponse.json({ error: result.message }, { status: result.status });
    return NextResponse.json(publicWebhook(result.value));
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 });
  }
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const result = await deleteWebhook(id, await currentUserId());
    if (!result.ok) return NextResponse.json({ error: result.message }, { status: result.status });
    return NextResponse.json({ ok: true });
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 });
  }
}
