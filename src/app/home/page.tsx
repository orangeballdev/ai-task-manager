// Home / New: the pastel hero prompt ("What should your agents work on?") that hands off to
// the assistant chat, and the Recent grid with real output previews.
import type { Metadata } from "next";
import { prisma } from "@/lib/db";
import { getEnabledPlugins } from "@/lib/workload-settings";
import { enabledWorkloads } from "@/plugins/registry";
import { loadRepoChoices } from "@/lib/shell-store";
import { loadHomeRecent } from "@/lib/home-recent-store";
import { getCurrentSession } from "@/lib/auth/session";
import { HomeHero } from "./HomeHero";
import { RecentGrid } from "./RecentGrid";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Home · AI Task Manager" };

export default async function HomePage() {
  const userId = (await getCurrentSession())?.user.id ?? null;
  const [enabled, repos, recent, lastWithRepo, boardSetting] = await Promise.all([
    getEnabledPlugins(prisma),
    loadRepoChoices(),
    loadHomeRecent(userId),
    prisma.task.findFirst({
      where: { isRecurringTemplate: false, repos: { some: {} } },
      orderBy: { updatedAt: "desc" },
      select: { repos: { select: { url: true }, take: 1 } },
    }) as Promise<{ repos: { url: string }[] } | null>,
    prisma.setting.findUnique({ where: { key: "task_board_enabled" } }),
  ]);
  const workloads = enabledWorkloads(enabled).map((p) => ({ id: p.id, label: p.label, icon: p.icon }));
  // Pre-select the repo the user worked in last, when it's a saved one.
  const lastUrl = lastWithRepo?.repos[0]?.url;
  const defaultRepo = repos.find((r) => r.url === lastUrl)?.url ?? null;
  const seeAllHref = boardSetting?.value === "false" ? "/tasks" : "/tasks/kanban";

  return (
    <div className="w-full flex flex-col">
      <HomeHero workloads={workloads} repos={repos} defaultWorkload={workloads[0]?.id ?? null} defaultRepo={defaultRepo} />
      <RecentGrid cards={recent} seeAllHref={seeAllHref} />
    </div>
  );
}
