// The single-task Delete flow shared by the task detail page (DeleteTaskButton) and the Kanban
// card dialog: the "Delete task" confirmation (with the "Also delete its output files" checkbox
// when there are outputs), then DELETE /api/tasks/[id]. Callers decide what happens afterwards
// (navigate away, drop the card from the board, …). The dialog, output lookup and fetch are
// passed in (src/components/delete-task.ts wires the real ones) so this stays unit-testable.
import type { ConfirmCheckboxOption, ConfirmOptions } from "@/components/ui/confirm-dialog";
import { beginDelete, endDelete } from "@/lib/delete-lock";

export type DeleteTaskOutcome =
  | { status: "cancelled" }
  | { status: "deleted" }
  | { status: "failed"; message: string };

export const DELETE_TASK_FAILED = "Failed to delete task. Please try again.";

export const DELETE_TASK_CONFIRM: ConfirmOptions = {
  title: "Delete task",
  description: "Are you sure you want to delete this task? This cannot be undone.",
  confirmLabel: "Delete",
  variant: "destructive",
};

export interface DeleteTaskDeps {
  confirm: (options: ConfirmOptions & { option?: ConfirmCheckboxOption }) => Promise<{ confirmed: boolean; checked: boolean }>;
  outputsOption: (taskId: string) => Promise<ConfirmCheckboxOption | undefined>;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  /** Called once the user has confirmed, right before the request. */
  onStart?: () => void;
}

/** The server's error message from a failed response, else the generic one. */
async function errorMessage(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: unknown };
    if (typeof body?.error === "string" && body.error.trim()) return body.error;
  } catch {
    // No JSON body.
  }
  return DELETE_TASK_FAILED;
}

/** Asks for confirmation, then deletes the task. Never throws. */
export async function runDeleteTaskFlow(taskId: string, deps: DeleteTaskDeps): Promise<DeleteTaskOutcome> {
  const { confirmed, checked: deleteOutputs } = await deps.confirm({
    ...DELETE_TASK_CONFIRM,
    option: await deps.outputsOption(taskId),
  });
  if (!confirmed) return { status: "cancelled" };
  deps.onStart?.();
  beginDelete();
  try {
    const res = await deps.fetch(`/api/tasks/${encodeURIComponent(taskId)}${deleteOutputs ? "?deleteOutputs=1" : ""}`, { method: "DELETE" });
    if (res.ok) return { status: "deleted" };
    return { status: "failed", message: await errorMessage(res) };
  } catch {
    return { status: "failed", message: DELETE_TASK_FAILED };
  } finally {
    endDelete();
  }
}
