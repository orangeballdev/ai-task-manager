import Link from "next/link";
import { FileQuestion, SearchX, ArrowLeft, Home } from "lucide-react";
import { buttonVariants } from "@/components/ui/button";

/**
 * The app's 404 screen, rendered inside the root layout (header/nav stay visible) by
 * `src/app/not-found.tsx` (unknown routes) and `src/app/tasks/[id]/not-found.tsx`
 * (a task id that doesn't exist, e.g. a deleted task). Uses only theme tokens, so it
 * follows the app's colours rather than Next.js's built-in unstyled 404 page.
 */
export type NotFoundKind = "page" | "task";

const COPY: Record<NotFoundKind, { title: string; message: string }> = {
  page: {
    title: "Page not found",
    message: "The page you're looking for doesn't exist or has moved. Check the address, or head back home.",
  },
  task: {
    title: "Task not found",
    message: "This task may have been deleted, or the link is wrong.",
  },
};

export function NotFoundState({ kind = "page" }: { kind?: NotFoundKind }) {
  const { title, message } = COPY[kind];
  const Icon = kind === "task" ? FileQuestion : SearchX;
  return (
    <div className="flex w-full justify-center px-1 py-10 sm:py-20" data-testid={`not-found-${kind}`}>
      <div className="flex w-full max-w-md flex-col items-center gap-5 rounded-xl bg-card px-6 py-10 text-center text-card-foreground ring-1 ring-foreground/10">
        <div className="flex size-14 items-center justify-center rounded-full bg-muted text-muted-foreground" aria-hidden="true">
          <Icon size={28} strokeWidth={1.75} />
        </div>
        <div className="flex flex-col gap-2">
          <p className="font-mono text-xs uppercase tracking-widest text-muted-foreground">404</p>
          <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
          <p className="text-sm text-muted-foreground">{message}</p>
        </div>
        <div className="flex flex-wrap items-center justify-center gap-2">
          {kind === "task" ? (
            <Link href="/tasks" className={buttonVariants({ size: "lg" })}>
              <ArrowLeft /> Back to tasks
            </Link>
          ) : (
            <Link href="/" className={buttonVariants({ size: "lg" })}>
              <Home /> Go home
            </Link>
          )}
        </div>
      </div>
    </div>
  );
}
