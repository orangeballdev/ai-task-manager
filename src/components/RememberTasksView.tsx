"use client";

// Remembers which tasks view (list or board) the user last opened, in a cookie the task page
// reads for its "← Tasks" link — see src/lib/tasks-home.ts.
import { useEffect } from "react";
import { TASKS_VIEW_COOKIE, type TasksView } from "@/lib/tasks-home";

export function RememberTasksView({ view }: { view: TasksView }) {
  useEffect(() => {
    document.cookie = `${TASKS_VIEW_COOKIE}=${view}; path=/; max-age=${60 * 60 * 24 * 365}; samesite=lax`;
  }, [view]);
  return null;
}
