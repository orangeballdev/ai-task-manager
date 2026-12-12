import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { normalizeWebhookMode } from "@/lib/pr-webhook";
import { newWebhookPublicId } from "@/lib/webhook-ids";
import { currentUserId, findManageableWebhook, maskWebhook } from "@/lib/webhooks-store";

// Another account's webhook answers 404, exactly like a missing one.

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const webhook = await findManageableWebhook(id, await currentUserId());
    if (!webhook) return NextResponse.json({ error: "Not found" }, { status: 404 });
    return NextResponse.json(maskWebhook(webhook));
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 });
  }
}

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const body = await req.json();
    const { name, secretToken, secretHeader, taskTitle, taskDescription, taskContext, repoUrl, repoAlias, repoBranch, reviewOnUpdate, isEnabled } = body;

    const userId = await currentUserId();
    const existing = await findManageableWebhook(id, userId);
    if (!existing) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const updated = await prisma.webhook.update({
      where: { id },
      data: {
        ...(name !== undefined && { name }),
        ...(secretToken !== undefined && { secretToken }),
        ...(secretHeader !== undefined && { secretHeader }),
        ...(taskTitle !== undefined && { taskTitle }),
        ...(taskDescription !== undefined && { taskDescription }),
        ...(taskContext !== undefined && { taskContext }),
        ...(repoUrl !== undefined && { repoUrl }),
        ...(repoAlias !== undefined && { repoAlias }),
        ...(repoBranch !== undefined && { repoBranch }),
        ...(body.mode !== undefined && { mode: normalizeWebhookMode(body.mode) }),
        ...(typeof reviewOnUpdate === "boolean" && { reviewOnUpdate }),
        // Stops accepting the pre-UUID slug URL (see the webhook_uuid_owner migration).
        ...(body.retireLegacySlug === true && { legacySlug: null }),
        // A new trigger URL, e.g. after the old one leaked; the old one stops working at once.
        ...(body.regeneratePublicId === true && { publicId: newWebhookPublicId() }),
        // An unowned webhook is adopted by whoever edits it next.
        ...(!existing.createdByUserId && !!userId && { createdByUserId: userId }),
        ...(isEnabled !== undefined && { isEnabled }),
      },
    });

    return NextResponse.json(maskWebhook(updated));
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 });
  }
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const existing = await findManageableWebhook(id, await currentUserId());
    if (!existing) return NextResponse.json({ error: "Not found" }, { status: 404 });
    await prisma.webhook.delete({ where: { id } });
    return NextResponse.json({ ok: true });
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 });
  }
}
