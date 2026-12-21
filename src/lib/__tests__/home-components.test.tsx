// Home's components (src/app/home/*) rendered to HTML with react-dom/server: the composer's
// initial state (no preselected chips) and the compact Recent list (gallery opt-in).
import { test } from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { HomeHero } from "@/app/home/HomeHero";
import { RecentGrid } from "@/app/home/RecentGrid";
import { HOME_RECENT_LIMIT } from "@/lib/home-recent";
import type { HomeRecentCard } from "@/lib/home-recent-store";
import { INITIAL_COMPOSER, assistantHrefFor, assistantMessageFor, homePromptFromParams } from "@/lib/shell";

const count = (html: string, needle: string) => html.split(needle).length - 1;

const router = { push: () => {}, replace: () => {}, refresh: () => {}, back: () => {}, forward: () => {}, prefetch: () => {} };
function withRouter(node: React.ReactNode) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a minimal stub of the app router
  return <AppRouterContext.Provider value={router as any}>{node}</AppRouterContext.Provider>;
}

const workloads = [
  { id: "coding", label: "Coding", icon: "Code2" },
  { id: "video", label: "Video", icon: "Clapperboard" },
];
const repos = [{ alias: "ai-task-manager", url: "https://github.com/me/ai-task-manager.git" }];

test("the composer starts with no chips: no default workload, no last-used repo", () => {
  assert.deepEqual({ ...INITIAL_COMPOSER }, { workload: null, repo: null });
  const html = renderToStaticMarkup(withRouter(<HomeHero workloads={workloads} repos={repos} />));
  assert.equal(count(html, 'data-testid="prompt-chip"'), 0);
  assert.doesNotMatch(html, /Remove workload/);
  assert.doesNotMatch(html, /Remove repository/);
  // Chips are added only through "+ Repo or workload".
  assert.match(html, /aria-label="Choose repo or workload"/);
});

test("a prompt with no chips still makes a valid hand-off and first message", () => {
  const href = assistantHrefFor({ text: "Write the release notes", ...INITIAL_COMPOSER });
  assert.equal(href, "/chat?q=Write+the+release+notes");
  const prompt = homePromptFromParams(new URLSearchParams(href.split("?")[1]));
  assert.deepEqual(prompt, { text: "Write the release notes", workload: null, repo: null });
  assert.equal(assistantMessageFor(prompt!), "Write the release notes");
});

// --- Recent ------------------------------------------------------------------------------

const card = (over: Partial<HomeRecentCard> = {}): HomeRecentCard => ({
  id: "t1",
  title: "Fix the share sheet",
  workload: "coding",
  statusLabel: "Running",
  tone: "running",
  needsYou: false,
  context: "whosfreewhen-app",
  contextIsRepo: true,
  pinned: false,
  updatedAt: "2026-12-21T10:00:00.000Z",
  preview: { kind: "image", url: "/api/files/f1", label: "Screenshot", play: false },
  ...over,
});
const cards = [
  card(),
  card({ id: "t2", title: "Weekly report", workload: "general", statusLabel: "Needs you", tone: "needs", needsYou: true, context: "general", contextIsRepo: false, preview: { kind: "placeholder", workload: "general" } }),
  card({ id: "t3", title: "Pinned mockup", workload: "design", statusLabel: "Done", tone: "review", pinned: true, context: "design", contextIsRepo: false }),
];

test("Home shows a short Recent list (6 items) with a View all link", () => {
  assert.equal(HOME_RECENT_LIMIT, 6);
  const html = renderToStaticMarkup(withRouter(<RecentGrid cards={cards} seeAllHref="/tasks/kanban" />));
  assert.match(html, /href="\/tasks\/kanban"[^>]*>View all</);
});

test("Recent is a compact list by default: icon, title, status word and context, no large previews", () => {
  const html = renderToStaticMarkup(withRouter(<RecentGrid cards={cards} seeAllHref="/tasks" />));
  assert.match(html, /data-view="compact"/);
  assert.match(html, /data-testid="recent-compact"/);
  assert.doesNotMatch(html, /recent-gallery|<img|<iframe|<video|aspect-\[16\/10\]/);
  assert.equal(count(html, 'data-testid="recent-item"'), 3);
  // Pinned first, with a filled pin and an Unpin button; the others can be pinned.
  assert.ok(html.indexOf("Pinned mockup") < html.indexOf("Fix the share sheet"));
  assert.match(html, /aria-pressed="true" aria-label="Unpin Pinned mockup"/);
  assert.match(html, /aria-label="Pin Fix the share sheet"/);
  // Status colours (a coloured word + dot), the context (repo alias in mono, else workload) and the needs-you dot.
  assert.match(html, /data-tone="running"[^>]*><span class="status-dot" data-pulse="true"/);
  assert.match(html, /data-tone="needs"/);
  assert.match(html, /font-mono[^"]*">whosfreewhen-app</);
  assert.equal(count(html, 'data-testid="needs-you-dot"'), 1);
  // Click-through to the task.
  assert.match(html, /href="\/tasks\/t1"/);
  // The view toggle: compact on, gallery available as an opt-in.
  assert.match(html, /aria-pressed="true" aria-label="Compact list"/);
  assert.match(html, /aria-pressed="false" aria-label="Gallery with previews"/);
});

test("the gallery is opt-in and shows output previews", () => {
  const html = renderToStaticMarkup(withRouter(<RecentGrid cards={cards} seeAllHref="/tasks" initialView="gallery" />));
  assert.match(html, /data-testid="recent-gallery"/);
  assert.match(html, /<img src="\/api\/files\/f1"/);
  assert.equal(count(html, 'data-testid="recent-item"'), 3);
  assert.equal(count(html, 'data-testid="needs-you-dot"'), 1);
});
