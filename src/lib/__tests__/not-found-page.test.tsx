// The app's 404 screens rendered to HTML with react-dom/server: an unknown route
// (src/app/not-found.tsx) gets the generic "Page not found" state, and a missing task id
// (src/app/tasks/[id]/not-found.tsx, e.g. a deleted task) the task-specific one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { NotFoundState } from "@/components/NotFoundState";
import RootNotFound from "@/app/not-found";
import TaskNotFound from "@/app/tasks/[id]/not-found";

test("unknown route renders the generic page-not-found state with a link home", () => {
  const html = renderToStaticMarkup(<RootNotFound />);
  assert.match(html, /data-testid="not-found-page"/);
  assert.match(html, /Page not found/);
  assert.match(html, /href="\/"/);
  assert.match(html, /Go home/);
  assert.doesNotMatch(html, /Task not found/);
});

test("missing task id renders the task-not-found state with a link back to the tasks", () => {
  const html = renderToStaticMarkup(<TaskNotFound />);
  assert.match(html, /data-testid="not-found-task"/);
  assert.match(html, /Task not found/);
  assert.match(html, /may have been deleted, or the link is wrong/);
  assert.match(html, /href="\/tasks"/);
  assert.match(html, /Back to tasks/);
});

test("not-found state uses theme tokens, never hard-coded colours", () => {
  for (const kind of ["page", "task"] as const) {
    const html = renderToStaticMarkup(<NotFoundState kind={kind} />);
    assert.match(html, /bg-card/);
    assert.match(html, /text-muted-foreground/);
    assert.doesNotMatch(html, /style="/);
    assert.doesNotMatch(html, /#[0-9a-fA-F]{3,6}\b/);
  }
});
