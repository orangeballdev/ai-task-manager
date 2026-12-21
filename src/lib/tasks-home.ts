// Where "← Tasks" (the task page's breadcrumb) and the new-task form's fallbacks go: the tasks
// view the user actually uses, not always the /tasks list. Order: an explicit `?from=` on the
// link, then the last tasks view they visited (the `tasks_view` cookie, set by
// <RememberTasksView>), then the home page setting when it's a tasks view, then /tasks. The board
// is skipped while it's switched off (Settings → General). Pure, unit-tested.

export const TASKS_VIEW_COOKIE = "tasks_view";
export type TasksView = "list" | "kanban";

export const TASKS_VIEW_HREF: Record<TasksView, string> = { list: "/tasks", kanban: "/tasks/kanban" };

export function parseTasksView(raw: string | null | undefined): TasksView | null {
  return raw === "list" || raw === "kanban" ? raw : null;
}

export function resolveTasksHome(opts: {
  from?: string | null;
  lastView?: string | null;
  homePage?: string | null;
  boardEnabled?: boolean;
}): string {
  const boardOk = opts.boardEnabled !== false;
  const pick = (view: TasksView | null) => (view && (view !== "kanban" || boardOk) ? TASKS_VIEW_HREF[view] : null);
  return (
    pick(parseTasksView(opts.from)) ??
    pick(parseTasksView(opts.lastView)) ??
    pick(opts.homePage === "/tasks/kanban" ? "kanban" : opts.homePage === "/tasks" ? "list" : null) ??
    "/tasks"
  );
}

export const DEFAULT_HOME_PAGE = "/chat";

/**
 * Where "/" goes: the page picked in Settings → General, else the assistant chat. "/" and
 * "/home" are older saved values that mean the default. A picked board falls back to the list
 * while the board is off.
 */
export function resolveHomePage(homePage: string | null | undefined, boardEnabled = true): string {
  const page = !homePage || homePage === "/" || homePage === "/home" ? DEFAULT_HOME_PAGE : homePage;
  return page === TASKS_VIEW_HREF.kanban && !boardEnabled ? TASKS_VIEW_HREF.list : page;
}

/** The `tasks_view` value in a `document.cookie` string. */
export function lastTasksViewFromCookie(cookie: string | null | undefined): TasksView | null {
  for (const part of (cookie ?? "").split(";")) {
    const [k, v] = part.trim().split("=");
    if (k === TASKS_VIEW_COOKIE) return parseTasksView(v);
  }
  return null;
}
