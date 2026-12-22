// The task detail page's Prompt tab renders the prompt (and context) through MarkdownContent,
// so agent prompts with fenced JSON and inline code show as code, not raw backticks.
import { test } from "node:test";
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { MarkdownContent } from "@/components/MarkdownContent";

const prompt = [
  "## Plan",
  "",
  "Write your actions to `.agent-actions.json` like this:",
  "",
  "```json",
  '{',
  '  "tasks": [{ "title": "Fix <bug> & ship" }]',
  '}',
  "```",
  "",
  "```",
  "plain fenced block",
  "```",
  "",
  "- one",
  "- [docs](https://example.com)",
  "",
  "<script>alert(1)</script>",
].join("\n");

test("a prompt with a fenced json block and inline code renders as markdown", () => {
  const html = renderToStaticMarkup(<MarkdownContent content={prompt} />);
  // Inline code, without literal backticks.
  assert.match(html, /<code class="[^"]*font-mono[^"]*">\.agent-actions\.json<\/code>/);
  assert.doesNotMatch(html, /`/);
  // Fenced blocks become monospaced, horizontally scrolling <pre> blocks; no fence lines leak.
  assert.equal((html.match(/<pre class="[^"]*overflow-x-auto[^"]*font-mono/g) ?? []).length, 2);
  assert.doesNotMatch(html, /```|>json\n/);
  assert.match(html, /<code class="[^"]*language-json[^"]*">/);
  // JSON inside the fence is verbatim (escaped, newlines and indentation kept).
  assert.match(html, /\{\n {2}&quot;tasks&quot;: \[\{ &quot;title&quot;: &quot;Fix &lt;bug&gt; &amp; ship&quot; \}\]\n\}/);
  assert.match(html, /plain fenced block/);
  // Headings, lists, links.
  assert.match(html, /<h2[^>]*>Plan<\/h2>/);
  assert.match(html, /<li[^>]*>one<\/li>/);
  assert.match(html, /<a href="https:\/\/example.com"[^>]*rel="noopener noreferrer"[^>]*>docs<\/a>/);
  // Raw HTML is never injected.
  assert.doesNotMatch(html, /<script>/);
});
