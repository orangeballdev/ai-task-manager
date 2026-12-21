// The signed-in app frame: the shell fills exactly the viewport, so the document's
// scrollHeight equals the viewport height on every page (short pages included) — no blank
// area under the sidebar and footer. Checked on the pieces that decide it: shellFrame()
// (src/lib/shell.ts), the html/body rules in globals.css and the root layout's classes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fillsViewport, shellFrame } from "../shell";

const root = path.resolve(__dirname, "../../..");
const css = readFileSync(path.join(root, "src/app/globals.css"), "utf8");
const layout = readFileSync(path.join(root, "src/app/layout.tsx"), "utf8");
const classes = (s: string) => new Set(s.split(/\s+/));

test("html and body are exactly the viewport and never scroll (so scrollHeight == viewport height)", () => {
  const rule = /html\.app-frame,\s*html\.app-frame body\s*\{([^}]*)\}/.exec(css);
  assert.ok(rule, "html.app-frame rule");
  assert.match(rule![1], /height:\s*100%/);
  assert.match(rule![1], /overflow:\s*hidden/);
  // The signed-in <html> opts in, and its <body> no longer adds a 100vh min-height.
  assert.match(layout, /<html lang="en" className=\{`app-frame /);
  assert.doesNotMatch(layout, /<body className="min-h-screen bg-background text-foreground">\n\s*<a href="#main"/);
  // The rail and the sidebar are no longer sticky one-viewport boxes inside a taller page.
  assert.doesNotMatch(css, /\.shell-rail, \.shell-side \{\s*position: sticky/);
});

test("the shell fills its frame; only the content column scrolls", () => {
  for (const p of ["/home", "/chat", "/tasks/kanban", "/settings/general"]) {
    const f = shellFrame(p);
    const shell = classes(f.shell);
    assert.ok(shell.has("h-full") && shell.has("overflow-hidden"), `${p} shell`);
    assert.ok(![...shell].some((c) => /^min-h-|screen|vh/.test(c)), `${p} shell has no min-height / vh`);
    const column = classes(f.column);
    for (const c of ["flex-1", "min-h-0", "min-w-0", "overflow-y-auto", "overflow-x-hidden"]) assert.ok(column.has(c), `${p} column ${c}`);
  }
});

test("a fill page (the chat) takes the remaining height; other pages grow and scroll", () => {
  assert.equal(fillsViewport("/chat"), true);
  assert.equal(fillsViewport("/home"), false);
  assert.equal(fillsViewport("/chatter"), false);
  const chat = classes(shellFrame("/chat").main);
  for (const c of ["flex", "flex-col", "flex-1", "min-h-0"]) assert.ok(chat.has(c), `chat main ${c}`);
  const home = classes(shellFrame("/home").main);
  assert.ok(home.has("flex-[1_0_auto]"), "a normal page's main never shrinks below its content");
  // The chat sizes itself from the frame, not from a magic calc(100dvh - …).
  const chatApp = readFileSync(path.join(root, "src/components/chat/ChatApp.tsx"), "utf8");
  assert.doesNotMatch(chatApp, /100dvh|100vh|h-screen/);
});
