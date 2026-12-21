// Home's components (src/app/home/*) rendered to HTML with react-dom/server: the composer's
// initial state (no preselected chips) and the compact Recent list.
import { test } from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { HomeHero } from "@/app/home/HomeHero";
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
