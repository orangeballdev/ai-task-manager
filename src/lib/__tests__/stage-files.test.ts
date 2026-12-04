import { test } from "node:test";
import assert from "node:assert/strict";
import { isReviewableWorkspacePath, parseStageFiles, selectStageFiles, teamStageFilesNote } from "../stage-files";

test("isReviewableWorkspacePath skips root dot-entries, staged inputs/files and VCS/dependency dirs", () => {
  assert.equal(isReviewableWorkspacePath("output/report.md"), true);
  assert.equal(isReviewableWorkspacePath("my-repo/src/a.ts"), true);
  assert.equal(isReviewableWorkspacePath(".claude/skills/x/SKILL.md"), false);
  assert.equal(isReviewableWorkspacePath(".task-state.md"), false);
  assert.equal(isReviewableWorkspacePath("input/clip.mp4"), false);
  assert.equal(isReviewableWorkspacePath("files/ref.pdf"), false);
  assert.equal(isReviewableWorkspacePath("my-repo/.git/HEAD"), false);
  assert.equal(isReviewableWorkspacePath("my-repo/node_modules/x/index.js"), false);
  // A dot-file inside a repo is the stage's work.
  assert.equal(isReviewableWorkspacePath("my-repo/.env.example"), true);
});

test("selectStageFiles keeps files changed since the stage started, output/ first, newest first", () => {
  const start = "2026-01-01T00:10:00.000Z";
  const t = (iso: string) => Date.parse(iso);
  const { files, omitted } = selectStageFiles([
    { path: "repo/old.ts", size: 1, mtimeMs: t("2026-01-01T00:00:00Z") },
    { path: "repo/new.ts", size: 2, mtimeMs: t("2026-01-01T00:12:00Z") },
    { path: "output/a.md", size: 3, mtimeMs: t("2026-01-01T00:11:00Z") },
    { path: "output/b.md", size: 4, mtimeMs: t("2026-01-01T00:13:00Z") },
    { path: ".subtasks.json", size: 5, mtimeMs: t("2026-01-01T00:13:00Z") },
    // Within the timestamp slack.
    { path: "repo/edge.ts", size: 6, mtimeMs: t("2026-01-01T00:09:59Z") },
  ], start);
  assert.deepEqual(files.map((f) => f.path), ["output/b.md", "output/a.md", "repo/new.ts", "repo/edge.ts"]);
  assert.equal(omitted, 0);
  assert.equal(files[0].modifiedAt, "2026-01-01T00:13:00.000Z");
});

test("selectStageFiles caps the list and counts the rest", () => {
  const many = Array.from({ length: 5 }, (_, i) => ({ path: `output/${i}.txt`, size: i, mtimeMs: 1000 + i }));
  const { files, omitted } = selectStageFiles(many, null, 3);
  assert.equal(files.length, 3);
  assert.equal(omitted, 2);
});

test("parseStageFiles is lenient", () => {
  assert.equal(parseStageFiles("nope"), undefined);
  assert.deepEqual(parseStageFiles([{ path: "output/a" }, { size: 3 }, null]), [{ path: "output/a", size: 0, modifiedAt: "" }]);
});

test("teamStageFilesNote mentions the reviewer only for approval stages", () => {
  assert.match(teamStageFilesNote("Writer", false, "Editor"), /write every file/i);
  assert.doesNotMatch(teamStageFilesNote("Writer", false, "Editor"), /human/);
  const gated = teamStageFilesNote("Writer", true, "Editor");
  assert.match(gated, /human reviewer/);
  assert.match(gated, /before "Editor" starts/);
});
