import { KanbanBoard } from "@/components/KanbanBoard";
import { prisma } from "@/lib/db";
import { RememberTasksView } from "@/components/RememberTasksView";
import { TasksTabs } from "@/components/TasksTabs";
import { loadTasksTabs } from "@/lib/tasks-tabs-store";
import type { Task } from "@/lib/types";
import { getEnabledPlugins } from "@/lib/workload-settings";
import { enabledWorkloads } from "@/plugins/registry";

export const dynamic = "force-dynamic";

export default async function KanbanPage({ searchParams }: { searchParams: Promise<{ workload?: string }> }) {
  const { workload } = await searchParams;
  const tabs = await loadTasksTabs();
  const workloads = enabledWorkloads(await getEnabledPlugins(prisma)).map((p) => ({ id: p.id, label: p.label, icon: p.icon }));
  const tasks: Task[] = await prisma.task.findMany({
    where: {
      isRecurringTemplate: false,
    },
    include: {
      repos: true,
      aiProvider: { select: { name: true, type: true, model: true } },
      // Top-level file entries only (a task's output files live inside a single
      // wrapper folder, so this is normally just that one folder).
      files: { where: { parentId: null }, select: { id: true, isFolder: true }, orderBy: { createdAt: "asc" } },
    },
    orderBy: { updatedAt: "desc" },
  });

  return (
    <div className="w-full">
      <RememberTasksView view="kanban" />
      <TasksTabs active="board" {...tabs} />
      {/* ?workload= comes from a link (the ⌘K palette) or a chip; absent = the remembered filter. */}
      <KanbanBoard tasks={tasks} workloads={workloads} initialWorkload={workload === undefined ? undefined : workload || null} />
    </div>
  );
}
