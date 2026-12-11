import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { getCurrentSession } from "@/lib/auth/session";
import { normalizeWebhookMode } from "@/lib/pr-webhook";

function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function maskWebhook(webhook: { secretToken: string; [key: string]: unknown }) {
  return { ...webhook, secretToken: "***" };
}

export async function GET() {
  try {
    const webhooks = await prisma.webhook.findMany({ orderBy: { createdAt: "asc" } });
    return NextResponse.json(webhooks.map(maskWebhook));
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const { name, slug: rawSlug, secretToken, secretHeader, taskTitle, taskDescription, taskContext, repoUrl, repoAlias, repoBranch, reviewOnUpdate, isEnabled = true } = body;
    const mode = normalizeWebhookMode(body.mode);

    // A pull request review webhook builds its title and description from the PR when left blank.
    if (!name || !secretToken || (mode === "task" && (!taskTitle || !taskDescription))) {
      return NextResponse.json(
        { error: mode === "task" ? "name, secretToken, taskTitle, and taskDescription are required" : "name and secretToken are required" },
        { status: 400 }
      );
    }

    const slug = rawSlug ? String(rawSlug).trim() : slugify(name);

    const existing = await prisma.webhook.findUnique({ where: { slug } });
    if (existing) {
      return NextResponse.json({ error: "A webhook with that slug already exists" }, { status: 409 });
    }

    const webhook = await prisma.webhook.create({
      data: {
        name,
        slug,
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
        // Its tasks clone with this account's SSH keys.
        createdByUserId: (await getCurrentSession())?.user.id ?? null,
        isEnabled,
      },
    });

    return NextResponse.json(maskWebhook(webhook), { status: 201 });
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 });
  }
}
