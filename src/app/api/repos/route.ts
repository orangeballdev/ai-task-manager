import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import {
  excludeSavedRepos,
  getHiddenRecentRepoUrls,
  getSavedRepos,
  hideRecentRepo,
  type SavedRepo,
} from "@/lib/repos";
import { addRepository, removeRepository, updateRepository } from "@/lib/repo-service";

type GitMode = "branch" | "target" | "main" | "pr";

interface RepoDefaults {
  lastBranch?: string;
  lastGitMode?: GitMode;
  lastTargetBranch?: string;
}

// Derive the "after task completes" mode from the task fields that were saved
// alongside a given repo, so the new-task form can prepopulate it the next
// time the same repo is used. Mirrors the gitMode derivation logic used in
// tasks/new & edit pages (targetBranch > pushToMain > createPR > plain branch).
function deriveGitMode(task: { pushToMain: boolean; createPR: boolean; targetBranch: string | null } | null | undefined): GitMode | undefined {
  if (!task) return undefined;
  if (task.targetBranch) return "target";
  if (task.pushToMain) return "main";
  if (task.createPR) return "pr";
  return "branch";
}

export async function GET() {
  const [recentRepoRows, savedRepos, hiddenRecentUrls] = await Promise.all([
    prisma.taskRepo.findMany({
      select: {
        url: true,
        alias: true,
        branch: true,
        task: { select: { pushToMain: true, createPR: true, targetBranch: true } },
      },
      // One row per distinct url, keeping the most recently created (id desc),
      // so the attached branch/gitMode reflect the last time this repo was used.
      distinct: ["url"],
      orderBy: { id: "desc" },
    }),
    getSavedRepos(),
    getHiddenRecentRepoUrls(),
  ]);
  const hiddenSet = new Set(hiddenRecentUrls);

  interface RecentRepo { url: string; alias: string; lastBranch?: string; lastGitMode?: GitMode; lastTargetBranch?: string }

  const recentRepos: RecentRepo[] = recentRepoRows.map((r: { url: string; alias: string; branch: string | null; task: { pushToMain: boolean; createPR: boolean; targetBranch: string | null } | null }) => ({
    url: r.url,
    alias: r.alias,
    lastBranch: r.branch ?? undefined,
    lastGitMode: deriveGitMode(r.task),
    lastTargetBranch: r.task?.targetBranch ?? undefined,
  }));

  const recentByUrl = new Map(recentRepos.map((r) => [r.url, r]));

  function defaultsFor(url: string): RepoDefaults {
    const match = recentByUrl.get(url);
    if (!match) return {};
    return {
      lastBranch: match.lastBranch,
      lastGitMode: match.lastGitMode,
      lastTargetBranch: match.lastTargetBranch,
    };
  }

  // Return saved repos first (with saved: true), then recent ones not already in saved list
  // (matched by normalized scope, so e.g. an SSH vs HTTPS form of the same repo doesn't show
  // up twice) and not explicitly dismissed by the user. Each entry carries the last-used
  // branch / "after task completes" setting (when known) so the new-task form can prepopulate
  // those fields when a repo is picked from the dropdown.
  const result = [
    ...savedRepos.map((r: SavedRepo) => ({ ...r, saved: true, ...defaultsFor(r.url) })),
    ...excludeSavedRepos(recentRepos, savedRepos)
      .filter((r: RecentRepo) => !hiddenSet.has(r.url))
      .map((r: RecentRepo) => ({ ...r, saved: false })),
  ];

  return NextResponse.json(result);
}

// Add a saved repo. 409 when it's already saved (also as the same repo in SSH vs
// HTTPS form) — use PATCH to change it. Shares src/lib/repo-service.ts with
// /api/v1/repos and the MCP repository tools.
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body) return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
  const result = await addRepository(body);
  if (!result.ok) return NextResponse.json({ error: result.message }, { status: result.status });
  return NextResponse.json({ ok: true, repo: result.value });
}

// Update alias, clone URL (`newUrl`), the concurrent-task cap and/or any of the
// per-repo task defaults of an already-saved repo. Keys left out are unchanged,
// `null` clears one. 404 for a repo that isn't saved, 409 when `newUrl` is taken.
export async function PATCH(req: NextRequest) {
  const body = await req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body) return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
  const result = await updateRepository(body);
  if (!result.ok) return NextResponse.json({ error: result.message }, { status: result.status });
  return NextResponse.json({ ok: true, repo: result.value });
}

// Removes a repository. `scope: "recent"` dismisses a not-yet-saved entry
// from the "Recently used" list (cosmetic only — task history is untouched).
// Any other scope (the default) removes a saved preset, deleting its default
// context.
export async function DELETE(req: NextRequest) {
  const body = await req.json() as { url?: string; scope?: "recent" | "saved" };
  const { url, scope } = body;
  if (!url) return NextResponse.json({ error: "url is required" }, { status: 400 });

  if (scope === "recent") {
    await hideRecentRepo(url);
  } else {
    const result = await removeRepository({ url });
    if (!result.ok) return NextResponse.json({ error: result.message }, { status: result.status });
  }
  return NextResponse.json({ ok: true });
}
