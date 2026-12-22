// confirmAndDeleteTask(): the shared single-task Delete flow (src/lib/delete-task-flow.ts) wired
// to the app's confirmation dialog, the output-files checkbox and fetch. Used by the task page's
// Delete button (DeleteTaskButton) and the Kanban card dialog.
import { confirmWithOption } from "@/components/ui/confirm-dialog";
import { deleteOutputsOption } from "@/components/delete-outputs-option";
import { runDeleteTaskFlow, type DeleteTaskOutcome } from "@/lib/delete-task-flow";

export type { DeleteTaskOutcome };

export function confirmAndDeleteTask(taskId: string, options: { onStart?: () => void } = {}): Promise<DeleteTaskOutcome> {
  return runDeleteTaskFlow(taskId, {
    confirm: confirmWithOption,
    outputsOption: (id) => deleteOutputsOption({ ids: [id] }, 1),
    fetch: (url, init) => fetch(url, init),
    onStart: options.onStart,
  });
}
