// startImmediately(): the shared "Start immediately" flow (src/lib/start-immediately-flow.ts)
// wired to the confirmation dialog, fetch and toasts. Used by the task page's button
// (StartImmediatelyButton) and the Kanban card dialog.
import { toast } from "sonner";
import { confirm } from "@/components/ui/confirm-dialog";
import { getAnalytics } from "@/components/WebAnalytics";
import { runStartImmediatelyFlow, type StartImmediatelyOutcome } from "@/lib/start-immediately-flow";

export async function startImmediately(taskId: string): Promise<StartImmediatelyOutcome> {
  const outcome = await runStartImmediatelyFlow(taskId, { confirm, fetch: (url, init) => fetch(url, init) });
  if (outcome.status === "started") {
    getAnalytics()?.capture("task_action", { action: "start_immediately" });
    toast.success("Starting now, ahead of the queue");
  } else if (outcome.status === "failed") {
    toast.error(outcome.message);
  }
  return outcome;
}
