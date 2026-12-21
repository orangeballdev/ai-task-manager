// Home / New: the pastel hero prompt ("What should your agents work on?") that hands off to
// the assistant chat — the focus of the page — and a compact Recent list under it (a gallery
// with output previews is an opt-in toggle).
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
  const [enabled, repos, recent, boardSetting] = await Promise.all([
    getEnabledPlugins(prisma),
    loadRepoChoices(),
    loadHomeRecent(userId),
    prisma.setting.findUnique({ where: { key: "task_board_enabled" } }),
  ]);
  const workloads = enabledWorkloads(enabled).map((p) => ({ id: p.id, label: p.label, icon: p.icon }));
  const seeAllHref = boardSetting?.value === "false" ? "/tasks" : "/tasks/kanban";

  return (
    <div className="w-full flex flex-col">
      {/* No chips to start with (no default workload or last-used repo): the user adds them with
          "+ Repo or workload", and they last only for this prompt. */}
      <HomeHero workloads={workloads} repos={repos} />
      <RecentGrid cards={recent} seeAllHref={seeAllHref} />
    </div>
  );
}
