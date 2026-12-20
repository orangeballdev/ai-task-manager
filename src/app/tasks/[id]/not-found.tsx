import type { Metadata } from "next";
import { NotFoundState } from "@/components/NotFoundState";

// notFound() from /tasks/[id] and its sub-pages (e.g. /files): the task id doesn't exist,
// typically because the task was deleted.
export const metadata: Metadata = { title: "Task not found · AI Task Manager" };

export default function TaskNotFound() {
  return <NotFoundState kind="task" />;
}
