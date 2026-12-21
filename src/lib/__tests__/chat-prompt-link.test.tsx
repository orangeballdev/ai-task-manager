// Prompt links into the chat (/chat?q=…): the prompt and the provider / model / effort picks they
// carry reach the reply box and the first message.
import { test } from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { SearchParamsContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { ChatApp } from "@/components/chat/ChatApp";
import { chatMessageBody } from "@/lib/assistant-chat";
import { assistantHrefFor, assistantMessageFor, homeModelChoice, homePromptFromParams } from "@/lib/shell";

const router = { push: () => {}, replace: () => {}, refresh: () => {}, back: () => {}, forward: () => {}, prefetch: () => {} };
function withRouter(node: React.ReactNode) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a minimal stub of the app router
  return <AppRouterContext.Provider value={router as any}>{node}</AppRouterContext.Provider>;
}

test("a prompt on its own makes a valid hand-off and first message", () => {
  const href = assistantHrefFor({ text: "Write the release notes" });
  assert.equal(href, "/chat?q=Write+the+release+notes");
  const prompt = homePromptFromParams(new URLSearchParams(href.split("?")[1]));
  assert.deepEqual(prompt, { text: "Write the release notes", workload: null, repo: null, providerId: "", model: "", effort: null });
  assert.equal(assistantMessageFor(prompt!), "Write the release notes");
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

test("the picks in a prompt link go into the chat's reply box and the first message", () => {
  const href = assistantHrefFor({ text: "Plan the release", workload: "coding", repo: null, providerId: "prov_1", model: "claude-sonnet-5-6", effort: "high" });
  const query = href.split("?")[1];
  const params = new URLSearchParams(query);
  // The chat's reply box starts with the same selection…
  const html = renderChat(query);
  assert.match(html, /aria-label="Model: Claude Sonnet 5.6"/);
  assert.match(html, /aria-label="Effort: High"/);
  // …and the first message (sent on load) carries it to the server.
  const prompt = homePromptFromParams(params)!;
  assert.deepEqual(chatMessageBody(assistantMessageFor(prompt), [], homeModelChoice(params)), {
    content: assistantMessageFor(prompt),
    attachmentIds: [],
    providerId: "prov_1",
    model: "claude-sonnet-5-6",
    effort: "high",
  });
});

test("without picks in the link the chat keeps its own defaults; an opened conversation ignores them", () => {
  const fresh = renderChat("q=Hi");
  assert.match(fresh, /aria-label="Model: Default model"/);
  assert.match(fresh, /aria-label="Effort: Medium"/);
  // ?c= opens a saved conversation, which restores what it last used: the hand-off doesn't apply.
  const opened = renderChat("c=conv1&q=Hi&model=claude-sonnet-5-6&effort=high");
  assert.match(opened, /aria-label="Model: Default model"/);
  assert.match(opened, /aria-label="Effort: Medium"/);
});
