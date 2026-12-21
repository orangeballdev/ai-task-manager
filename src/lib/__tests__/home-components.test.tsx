// Home's components (src/app/home/*) rendered to HTML with react-dom/server: the composer's
// initial state (no preselected chips, the chat's provider / model / effort pickers), the
// hand-off of those picks into the chat, and the compact Recent list (gallery opt-in).
import { test } from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { SearchParamsContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { HomeHero } from "@/app/home/HomeHero";
import { ChatApp } from "@/components/chat/ChatApp";
import { chatMessageBody } from "@/lib/assistant-chat";
import { RecentGrid } from "@/app/home/RecentGrid";
import { HOME_RECENT_LIMIT } from "@/lib/home-recent";
import type { HomeRecentCard } from "@/lib/home-recent-store";
import { INITIAL_COMPOSER, assistantHrefFor, assistantMessageFor, homeModelChoice, homePromptFromParams } from "@/lib/shell";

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
  assert.deepEqual(prompt, { text: "Write the release notes", workload: null, repo: null, providerId: "", model: "", effort: null });
  assert.equal(assistantMessageFor(prompt!), "Write the release notes");
});

// --- Provider / model / effort pickers ------------------------------------------------------

test("the composer has the chat reply box's provider, model and effort pickers, before Send", () => {
  const html = renderToStaticMarkup(withRouter(<HomeHero workloads={workloads} repos={repos} />));
  // The same component as the chat reply box (ChatModelPicker), with a new chat's defaults:
  // the connection's own model and medium effort. (The provider picker appears once the
  // enabled connections load in the browser, as in the chat; its rendering is covered in
  // chat-components.test.tsx.)
  assert.equal(count(html, 'data-testid="chat-model-picker"'), 1);
  assert.match(html, /aria-label="Model: Default model"/);
  assert.match(html, /aria-label="Effort: Medium"/);
  // Picker triggers never submit the form; the pickers sit before the send button.
  assert.doesNotMatch(html, /<button(?![^>]*type="button")[^>]*aria-label="(Model|Effort):/);
  assert.ok(html.indexOf('data-testid="chat-model-picker"') < html.indexOf('aria-label="Send to the assistant"'));
});

function renderChat(query: string) {
  return renderToStaticMarkup(
    withRouter(
      <SearchParamsContext.Provider value={new URLSearchParams(query) as never}>
        <ChatApp />
      </SearchParamsContext.Provider>,
    ),
  );
}

test("the picks made on Home go to /chat, into the chat's reply box and the first message", () => {
  const href = assistantHrefFor({ text: "Plan the release", workload: "coding", repo: null, providerId: "prov_1", model: "claude-sonnet-5-5", effort: "high" });
  const query = href.split("?")[1];
  const params = new URLSearchParams(query);
  // The chat's reply box starts with the same selection…
  const html = renderChat(query);
  assert.match(html, /aria-label="Model: Claude Sonnet 5.5"/);
  assert.match(html, /aria-label="Effort: High"/);
  // …and the first message (sent on load) carries it to the server.
  const prompt = homePromptFromParams(params)!;
  assert.deepEqual(chatMessageBody(assistantMessageFor(prompt), [], homeModelChoice(params)), {
    content: assistantMessageFor(prompt),
    attachmentIds: [],
    providerId: "prov_1",
    model: "claude-sonnet-5-5",
    effort: "high",
  });
});

test("without picks from Home the chat keeps its own defaults; an opened conversation ignores them", () => {
  const fresh = renderChat("q=Hi");
  assert.match(fresh, /aria-label="Model: Default model"/);
  assert.match(fresh, /aria-label="Effort: Medium"/);
  // ?c= opens a saved conversation, which restores what it last used: the hand-off doesn't apply.
  const opened = renderChat("c=conv1&q=Hi&model=claude-sonnet-5-5&effort=high");
  assert.match(opened, /aria-label="Model: Default model"/);
  assert.match(opened, /aria-label="Effort: Medium"/);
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
