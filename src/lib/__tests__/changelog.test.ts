import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import {
  changelogEntryPath,
  changelogPagePath,
  changelogPlainText,
  formatChangelogDate,
  paginateChangelog,
  parseChangelog,
} from "../changelog";

test("parses entries newest first with summary and body", () => {
  const md = [
    "# Changelog",
    "",
    "Intro text that is ignored.",
    "",
    "## 2026-10-01 · Older thing",
    "",
    "Older summary.",
    "",
    "## 2026-11-29 · What's new page",
    "",
    "First paragraph",
    "continues here.",
    "",
    "- a bullet",
  ].join("\n");
  const entries = parseChangelog(md);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].date, "2026-11-29");
  assert.equal(entries[0].title, "What's new page");
  assert.equal(entries[0].id, "2026-11-29-whats-new-page");
  assert.equal(entries[0].summary, "First paragraph\ncontinues here.");
  assert.match(entries[0].body, /- a bullet/);
  assert.equal(entries[1].title, "Older thing");
});

test("accepts several separators and keeps same-day order", () => {
  const entries = parseChangelog("## 2026-11-29 - A\n\nx\n\n## 2026-11-29 — B\n\ny\n\n## 2026-11-29: C\n\nz\n");
  assert.deepEqual(entries.map((e) => e.title), ["A", "B", "C"]);
});

test("ignores ## inside code fences", () => {
  const entries = parseChangelog("## 2026-11-29 · A\n\nText\n\n```md\n## not a heading\n```\n");
  assert.equal(entries.length, 1);
  assert.match(entries[0].body, /## not a heading/);
});

test("rejects malformed headings, bad dates, empty entries and duplicates", () => {
  assert.throws(() => parseChangelog("## Something new\n\ntext"), /must look like/);
  assert.throws(() => parseChangelog("## 2026-02-30 · Bad date\n\ntext"), /invalid date/);
  assert.throws(() => parseChangelog("## 2026-11-29 · Empty\n\n"), /no description/);
  assert.throws(() => parseChangelog("## 2026-11-29 · Same\n\na\n\n## 2026-11-29 · Same\n\nb"), /Duplicate/);
});

test("formats dates and strips markdown", () => {
  assert.equal(formatChangelogDate("2026-11-29"), "29 November 2026");
  assert.equal(changelogPlainText("See **the** [docs](/docs/teams) and `code`."), "See the docs and code.");
});

test("the repo's CHANGELOG.md parses", () => {
  const md = fs.readFileSync(path.join(__dirname, "../../../CHANGELOG.md"), "utf8");
  assert.ok(parseChangelog(md).length > 0);
});

test("paginates the What's new list and links entries to their page", () => {
  const entries = Array.from({ length: 23 }, (_, i) => ({ id: `e${i}` }));
  const pages = paginateChangelog(entries, 10);
  assert.deepEqual(pages.map((p) => p.length), [10, 10, 3]);
  assert.equal(pages[1][0].id, "e10");
  assert.deepEqual(paginateChangelog([], 10), [[]]);
  assert.throws(() => paginateChangelog(entries, 0));

  assert.equal(changelogPagePath(1), "changelog/");
  assert.equal(changelogPagePath(3), "changelog/page/3/");
  assert.equal(changelogEntryPath(entries, "e0", 10), "changelog/#e0");
  assert.equal(changelogEntryPath(entries, "e9", 10), "changelog/#e9");
  assert.equal(changelogEntryPath(entries, "e10", 10), "changelog/page/2/#e10");
  assert.equal(changelogEntryPath(entries, "e22", 10), "changelog/page/3/#e22");
  assert.equal(changelogEntryPath(entries, "missing", 10), "changelog/#missing");
});
