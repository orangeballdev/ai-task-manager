import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { isGitHostIntegrationId } from "@/lib/pr-review-integrations";

// The pull requests a Git host integration's scheduled review is tracking (GET), and
// "Check now" (POST): clears lastPolledAt so the worker polls on its next tick.

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!isGitHostIntegrationId(id)) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const tracks = await prisma.prReviewTrack.findMany({
    where: { integrationId: id },
    orderBy: [{ updatedAt: "desc" }],
    take: 100,
  });
  return NextResponse.json(
    tracks.map((t: {
      id: string; repoUrl: string; prNumber: number; prUrl: string; title: string; status: string;
      headSha: string | null; lastReviewedSha: string | null; lastReviewedAt: Date | null;
      pendingTaskId: string | null; failedSha: string | null; lastTaskId: string | null; updatedAt: Date;
    }) => ({
      id: t.id,
      repoUrl: t.repoUrl,
      prNumber: t.prNumber,
      prUrl: t.prUrl,
      title: t.title,
      status: t.status,
      headSha: t.headSha,
      lastReviewedSha: t.lastReviewedSha,
      lastReviewedAt: t.lastReviewedAt,
      reviewing: !!t.pendingTaskId,
      failedSha: t.failedSha,
      lastTaskId: t.lastTaskId,
      updatedAt: t.updatedAt,
    })),
  );
}

export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!isGitHostIntegrationId(id)) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const updated = await prisma.integration.updateMany({ where: { id, isEnabled: true }, data: { lastPolledAt: null } });
  if (updated.count === 0) return NextResponse.json({ error: "Turn the integration on first." }, { status: 409 });
  return NextResponse.json({ ok: true });
}
