import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { normalizeWebhookMode } from "@/lib/pr-webhook";
import { newWebhookPublicId, webhookOwnerFilter } from "@/lib/webhook-ids";
import { currentUserId, maskWebhook } from "@/lib/webhooks-store";

// Lists only the signed-in account's webhooks (plus unowned ones) — see src/lib/webhook-ids.ts.
export async function GET() {
  try {
    const webhooks = await prisma.webhook.findMany({
      where: webhookOwnerFilter(await currentUserId()),
      orderBy: { createdAt: "asc" },
    });
    return NextResponse.json(webhooks.map(maskWebhook));
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const { name, secretToken, secretHeader, taskTitle, taskDescription, taskContext, repoUrl, repoAlias, repoBranch, reviewOnUpdate, isEnabled = true } = body;
    const mode = normalizeWebhookMode(body.mode);

    // A pull request review webhook builds its title and description from the PR when left blank.
    if (!name || !secretToken || (mode === "task" && (!taskTitle || !taskDescription))) {
      return NextResponse.json(
        { error: mode === "task" ? "name, secretToken, taskTitle, and taskDescription are required" : "name and secretToken are required" },
        { status: 400 }
      );
    }

    const webhook = await prisma.webhook.create({
      data: {
        name,
        // The trigger URL is always a generated UUID; a "slug" in the body is ignored.
        publicId: newWebhookPublicId(),
        secretToken,
        secretHeader: secretHeader ?? "X-Webhook-Secret",
        taskTitle: taskTitle ?? "",
        taskDescription: taskDescription ?? "",
        taskContext: taskContext ?? null,
        repoUrl: repoUrl ?? null,
        repoAlias: repoAlias ?? null,
        repoBranch: repoBranch ?? null,
        mode,
        reviewOnUpdate: reviewOnUpdate !== false,
        // The owner: only it manages the webhook, and its tasks clone with this account's SSH keys.
        createdByUserId: await currentUserId(),
        isEnabled,
      },
    });

    return NextResponse.json(maskWebhook(webhook), { status: 201 });
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 });
  }
}
