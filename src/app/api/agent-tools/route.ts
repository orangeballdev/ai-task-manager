import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { listHeartbeats } from "@/lib/workload-settings";
import { liveHeartbeats } from "@/lib/capabilities";
import { allComponents, componentView, parseDesiredComponents, PLUGIN_COMPONENTS_SETTING } from "@/lib/plugin-components";
import { AGENT_PACKAGES_SETTING, packageViews, parseDesiredPackages } from "@/lib/agent-packages";

// GET /api/agent-tools — Files → Agent tools: every plugin download that's installed, wanted
// or in progress, and every package/file approved from an agent's tool request, with status
// and size across the live workers. Removing goes through PUT /api/workloads (components) and
// DELETE /api/agent-tools/packages/[id] (packages); the workers then delete them.
export async function GET() {
  const [heartbeats, componentsRow, packagesRow] = await Promise.all([
    listHeartbeats(prisma),
    prisma.setting.findUnique({ where: { key: PLUGIN_COMPONENTS_SETTING } }),
    prisma.setting.findUnique({ where: { key: AGENT_PACKAGES_SETTING } }),
  ]);
  const now = new Date();
  const desired = parseDesiredComponents(componentsRow?.value);
  const components = allComponents()
    .map(({ pluginLabel, component }) => ({ pluginLabel, ...componentView(component, desired, heartbeats, now) }))
    .filter((c) => c.wanted || !["not-installed", "unsupported"].includes(c.status));

  const reported = liveHeartbeats(heartbeats, now).map((hb) => {
    try { return JSON.parse(hb.components ?? "{}") as Record<string, { state: string }>; } catch { return {}; }
  });
  const packages = packageViews(parseDesiredPackages(packagesRow?.value), reported);
  const taskIds = [...new Set(packages.map((p) => p.taskId).filter((id): id is string => !!id))];
  const tasks = taskIds.length
    ? await prisma.task.findMany({ where: { id: { in: taskIds } }, select: { id: true, title: true } })
    : [];
  const titles = new Map(tasks.map((t: { id: string; title: string }) => [t.id, t.title]));
  return NextResponse.json({
    components,
    packages: packages.map((p) => ({ ...p, taskTitle: p.taskId ? titles.get(p.taskId) ?? null : null })),
    workersLive: reported.length,
  });
}
