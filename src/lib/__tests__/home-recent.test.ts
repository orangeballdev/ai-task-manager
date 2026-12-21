// Home's Recent grid (src/lib/home-recent.ts): which real preview a task's card shows, the
// diff-stat and markdown-excerpt parsing behind it, and pin ordering.
import { test } from "node:test";
import assert from "node:assert/strict";
import { markdownExcerpt, mergeRecent, orderByPins, parsePins, parseRecentArgs, parseShortStat, pickRecentPreview, RECENT_DEFAULT_LIMIT, togglePin, type RecentFile, type RecentTaskInput } from "../home-recent";

const task = (over: Partial<RecentTaskInput> = {}): RecentTaskInput => ({ workload: "coding", title: "Task", prUrl: null, prNumber: null, targetBranch: null, repos: [], ...over });
const file = (id: string, name: string, mimeType: string | null = null): RecentFile => ({ id, name, mimeType, size: 100 });

test("a design task with HTML outputs previews its page (index.html first) and counts the files", () => {
  const p = pickRecentPreview(task({ workload: "design" }), [file("a", "02-chat.html"), file("b", "index.html"), file("c", "notes.md")]);
  assert.deepEqual(p, { kind: "html", url: "/api/files/b/download?inline=1", label: "design · 2 HTML files" });
});

test("a video task shows its thumbnail with a play badge, or the video's first frame", () => {
  const withThumb = pickRecentPreview(task({ workload: "video" }), [file("v1", "reel-1.mp4"), file("v2", "reel-2.mp4"), file("i", "frame.png"), file("t", "thumbnail.jpg")]);
  assert.deepEqual(withThumb, { kind: "image", url: "/api/files/t/download?inline=1", label: "2 videos", play: true });
  const noThumb = pickRecentPreview(task({ workload: "video" }), [file("v1", "title-screen.mp4")]);
  assert.deepEqual(noThumb, { kind: "video", url: "/api/files/v1/download?inline=1#t=1", label: "title-screen.mp4" });
});

test("a PR task shows a PR summary with the diff when known", () => {
  const diff = { added: 42, removed: 187, files: 3, paths: ["docs/php.md"] };
  const p = pickRecentPreview(task({ prUrl: "https://github.com/o/r/pull/1187", prNumber: 1187, repos: [{ alias: "logs-saas", branch: "develop" }], title: "Simplify docs" }), [], diff);
  assert.deepEqual(p, { kind: "pr", label: "PR #1187", number: 1187, repo: "logs-saas", target: "develop", title: "Simplify docs", diff });
});

test("a markdown report becomes an excerpt card (report/summary preferred)", () => {
  const p = pickRecentPreview(task({ workload: "general" }), [file("n", "notes.md"), file("r", "report.md")]);
  assert.deepEqual(p, { kind: "markdown", fileId: "r", label: "report.md" });
});

test("no output → the peach placeholder with the workload icon", () => {
  assert.deepEqual(pickRecentPreview(task({ workload: "general" }), []), { kind: "placeholder", workload: "general" });
  assert.deepEqual(pickRecentPreview(task({ workload: null }), [file("x", "data.csv")]), { kind: "placeholder", workload: "coding" });
});

test("an image output is used when nothing better exists; MIME types count too", () => {
  assert.deepEqual(pickRecentPreview(task({ workload: "general" }), [file("p", "chart", "image/png")]), { kind: "image", url: "/api/files/p/download?inline=1", label: "chart", play: false });
});

test("git --shortstat parsing", () => {
  assert.deepEqual(parseShortStat(" 3 files changed, 42 insertions(+), 187 deletions(-)"), { files: 3, added: 42, removed: 187 });
  assert.deepEqual(parseShortStat(" 1 file changed, 1 insertion(+)"), { files: 1, added: 1, removed: 0 });
  assert.deepEqual(parseShortStat(" 2 files changed, 5 deletions(-)"), { files: 2, added: 0, removed: 5 });
  assert.equal(parseShortStat(""), null);
});

test("markdown excerpt: first heading + first lines, syntax stripped, fences skipped", () => {
  const md = "# WhosFreeWhen iOS — after the update\n\n**Verdict:** healthy, [no crash](http://x) increase.\n\n```js\nconst a = 1\n```\n- Sessions up 18%\n\n## Details\nmore";
  assert.deepEqual(markdownExcerpt(md), { heading: "WhosFreeWhen iOS — after the update", text: "Verdict: healthy, no crash increase. • Sessions up 18%" });
  const long = markdownExcerpt("x ".repeat(400), 20);
  assert.ok(long.text.length <= 20 && long.text.endsWith("…"));
});

test("pins: toggle, parse defensively, pinned first (latest pin first)", () => {
  assert.deepEqual(parsePins('["a","b"]'), ["a", "b"]);
  assert.deepEqual(parsePins("not json"), []);
  assert.deepEqual(parsePins('{"a":1}'), []);
  let pins = togglePin([], "b");
  pins = togglePin(pins, "c");
  assert.deepEqual(pins, ["c", "b"]);
  assert.deepEqual(togglePin(pins, "c"), ["b"]);
  const items = ["a", "b", "c", "d"].map((id) => ({ id }));
  assert.deepEqual(orderByPins(items, pins).map((i) => i.id), ["c", "b", "a", "d"]);
});

test("list_recent arguments: defaults, query-string values and validation", () => {
  assert.deepEqual(parseRecentArgs({}), { ok: true, value: { pinnedOnly: false, limit: RECENT_DEFAULT_LIMIT } });
  assert.deepEqual(parseRecentArgs({ pinnedOnly: "true", limit: "12" }), { ok: true, value: { pinnedOnly: true, limit: 12 } });
  assert.deepEqual(parseRecentArgs({ pinnedOnly: false, limit: 50 }), { ok: true, value: { pinnedOnly: false, limit: 50 } });
  assert.equal(parseRecentArgs({ limit: 0 }).ok, false);
  assert.equal(parseRecentArgs({ limit: 51 }).ok, false);
  assert.equal(parseRecentArgs({ limit: "3.5" }).ok, false);
  assert.equal(parseRecentArgs({ pinnedOnly: "maybe" }).ok, false);
});

test("Recent = pins first, then the latest without duplicates, capped at limit", () => {
  const t = (id: string) => ({ id });
  assert.deepEqual(mergeRecent([t("p1"), t("p2")], [t("a"), t("p1"), t("b")], 4).map((x) => x.id), ["p1", "p2", "a", "b"]);
  assert.deepEqual(mergeRecent([t("p1"), t("p2")], [t("a")], 1).map((x) => x.id), ["p1"]);
  assert.deepEqual(mergeRecent([t("p1")], [t("a")], 9, true).map((x) => x.id), ["p1"]);
});
