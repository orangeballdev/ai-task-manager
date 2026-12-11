import { test } from "node:test";
import assert from "node:assert/strict";
import {
  anchorComments,
  buildSummaryBody,
  clampPollMinutes,
  isFinishedTaskStatus,
  isPollDue,
  normalizePrReviewConfig,
  parseBitbucketCloudPullRequests,
  parseBitbucketServerDiff,
  parseBitbucketServerPullRequests,
  parseGitHubPulls,
  parseGitLabDiffs,
  parseGitLabMergeRequests,
  parseRepoList,
  parseReviewOutput,
  parseUnifiedDiff,
  planReviews,
  sameCommit,
  hostForRepo,
  repoAliasFromUrl,
  type OpenPr,
  type TrackedPr,
} from "../pr-review-integrations";
import { buildPolledReviewContext, REVIEW_PR_MARKER } from "../review-pr";

test("normalizePrReviewConfig: defaults, clamping and repo lists", () => {
  const c = normalizePrReviewConfig({});
  assert.equal(c.prReview, true);
  assert.equal(c.skipDrafts, true);
  assert.equal(c.pollMinutes, 10);
  assert.deepEqual(c.repos, []);
  assert.equal(c.token, undefined);

  const d = normalizePrReviewConfig({
    token: " t ",
    baseUrl: "https://git.example.com/",
    repos: "https://github.com/a/b\n\nhttps://github.com/a/b/\n https://github.com/a/c.git ",
    prReview: false,
    skipDrafts: false,
    pollMinutes: "1",
  });
  assert.equal(d.token, "t");
  assert.equal(d.baseUrl, "https://git.example.com");
  assert.deepEqual(d.repos, ["https://github.com/a/b", "https://github.com/a/c.git"]);
  assert.equal(d.prReview, false);
  assert.equal(d.skipDrafts, false);
  assert.equal(d.pollMinutes, 5);
  assert.equal(clampPollMinutes(99999), 1440);
  assert.equal(clampPollMinutes("abc"), 10);
  assert.deepEqual(parseRepoList(["x", "x", " y "]), ["x", "y"]);
});

test("isPollDue", () => {
  const now = new Date("2026-12-11T12:00:00Z");
  assert.equal(isPollDue(null, 10, now), true);
  assert.equal(isPollDue(new Date("2026-12-11T11:55:00Z"), 10, now), false);
  assert.equal(isPollDue(new Date("2026-12-11T11:50:00Z"), 10, now), true);
});

test("parseGitHubPulls", () => {
  const prs = parseGitHubPulls([
    {
      number: 7,
      html_url: "https://github.com/o/r/pull/7",
      title: "Add thing",
      user: { login: "dev" },
      draft: false,
      head: { ref: "feature", sha: "a".repeat(40), repo: { full_name: "o/r", clone_url: "https://github.com/o/r.git" } },
      base: { ref: "main", repo: { full_name: "o/r" } },
    },
    {
      number: 8,
      html_url: "https://github.com/o/r/pull/8",
      title: "Fork",
      user: { login: "x" },
      draft: true,
      head: { ref: "patch", sha: "b".repeat(40), repo: { full_name: "x/r", clone_url: "https://github.com/x/r.git" } },
      base: { ref: "main", repo: { full_name: "o/r" } },
    },
    { number: 9, head: {}, base: {} },
  ]);
  assert.equal(prs.length, 2);
  assert.deepEqual(
    { n: prs[0].number, src: prs[0].sourceBranch, tgt: prs[0].targetBranch, fork: prs[0].isFork, draft: prs[0].draft },
    { n: 7, src: "feature", tgt: "main", fork: false, draft: false },
  );
  assert.equal(prs[1].isFork, true);
  assert.equal(prs[1].draft, true);
  assert.equal(prs[1].sourceCloneUrl, "https://github.com/x/r.git");
});

test("parseGitLabMergeRequests", () => {
  const prs = parseGitLabMergeRequests([
    {
      iid: 3,
      web_url: "https://gitlab.com/g/p/-/merge_requests/3",
      title: "Draft: x",
      author: { username: "dev" },
      source_branch: "f",
      target_branch: "main",
      sha: "c".repeat(40),
      draft: true,
      source_project_id: 1,
      target_project_id: 1,
    },
  ]);
  assert.equal(prs.length, 1);
  assert.equal(prs[0].number, 3);
  assert.equal(prs[0].draft, true);
  assert.equal(prs[0].isFork, false);
  assert.equal(prs[0].headSha, "c".repeat(40));
});

test("parseBitbucketCloudPullRequests and parseBitbucketServerPullRequests", () => {
  const cloud = parseBitbucketCloudPullRequests({
    values: [
      {
        id: 4,
        title: "T",
        links: { html: { href: "https://bitbucket.org/w/r/pull-requests/4" } },
        author: { display_name: "Dev" },
        source: { branch: { name: "f" }, commit: { hash: "abcdef123456" }, repository: { full_name: "w/fork" } },
        destination: { branch: { name: "main" }, repository: { full_name: "w/r" } },
      },
    ],
  });
  assert.equal(cloud[0].headSha, "abcdef123456");
  assert.equal(cloud[0].isFork, true);
  assert.equal(cloud[0].sourceCloneUrl, "https://bitbucket.org/w/fork.git");

  const server = parseBitbucketServerPullRequests({
    values: [
      {
        id: 5,
        title: "S",
        links: { self: [{ href: "https://bb.example.com/projects/P/repos/r/pull-requests/5" }] },
        author: { user: { displayName: "Dev" } },
        fromRef: { id: "refs/heads/f", displayId: "f", latestCommit: "d".repeat(40), repository: { slug: "r", project: { key: "P" } } },
        toRef: { id: "refs/heads/main", displayId: "main", repository: { slug: "r", project: { key: "P" } } },
      },
    ],
  });
  assert.equal(server[0].number, 5);
  assert.equal(server[0].isFork, false);
  assert.equal(server[0].url, "https://bb.example.com/projects/P/repos/r/pull-requests/5");
});

test("sameCommit handles abbreviated hashes", () => {
  assert.equal(sameCommit("abcdef1234567890", "abcdef123456"), true);
  assert.equal(sameCommit("abcdef1234567890", "abcdef0"), false);
  assert.equal(sameCommit("abc", "abcdef"), false);
  assert.equal(sameCommit(null, "abc"), false);
});

const pr = (number: number, headSha: string, extra: Partial<OpenPr> = {}): OpenPr => ({
  number,
  url: `u/${number}`,
  title: "",
  author: "",
  sourceBranch: "f",
  targetBranch: "main",
  headSha,
  draft: false,
  isFork: false,
  ...extra,
});
const track = (prNumber: number, extra: Partial<TrackedPr> = {}): TrackedPr => ({
  prNumber,
  status: "open",
  lastReviewedSha: null,
  pendingSha: null,
  pendingTaskId: null,
  failedSha: null,
  ...extra,
});

test("planReviews: only unreviewed changes, never twice, never after merge", () => {
  const plan = planReviews(
    [
      pr(1, "aaaaaaa1"), // new PR
      pr(2, "bbbbbbb2"), // already reviewed at this commit
      pr(3, "ccccccc3"), // new commits since last review
      pr(4, "ddddddd4"), // review in flight
      pr(5, "eeeeeee5", { draft: true }),
      pr(6, "fffffff6"), // this commit's review failed
      pr(7, "0000007"), // reopened after being closed
    ],
    [
      track(2, { lastReviewedSha: "bbbbbbb2" }),
      track(3, { lastReviewedSha: "ccccccc0" }),
      track(4, { pendingTaskId: "t", pendingSha: "ddddddd4" }),
      track(6, { failedSha: "fffffff6" }),
      track(7, { status: "closed", lastReviewedSha: "0000006" }),
      track(8, { status: "open" }), // no longer open: check if merged
      track(9, { status: "merged" }),
    ],
    { skipDrafts: true },
  );
  assert.deepEqual(plan.review.map((r) => r.pr.number), [1, 3, 7]);
  assert.equal(plan.review[1].previousSha, "ccccccc0");
  assert.equal(plan.review[0].previousSha, null);
  assert.deepEqual(plan.gone, [8]);

  const withDrafts = planReviews([pr(5, "eeeeeee5", { draft: true })], [], { skipDrafts: false });
  assert.equal(withDrafts.review.length, 1);

  const merged = planReviews([pr(9, "9999999")], [track(9, { status: "merged" })], { skipDrafts: false });
  assert.equal(merged.review.length, 0);

  const limited = planReviews([pr(1, "1111111"), pr(2, "2222222")], [], { skipDrafts: false, limit: 1 });
  assert.equal(limited.review.length, 1);
});

test("isFinishedTaskStatus", () => {
  assert.equal(isFinishedTaskStatus("failed"), true);
  assert.equal(isFinishedTaskStatus("completed"), true);
  assert.equal(isFinishedTaskStatus(undefined), true);
  assert.equal(isFinishedTaskStatus("running"), false);
  assert.equal(isFinishedTaskStatus("paused"), false);
});

const GIT_DIFF = `diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,4 +1,5 @@
 line1
-old2
+new2
+new3
 line3
-- not a header
@@ -20,2 +21,3 @@ function f() {
 ctx20
+added22
 ctx21
diff --git a/old.txt b/renamed.txt
similarity index 90%
rename from old.txt
rename to renamed.txt
--- a/old.txt
+++ b/renamed.txt
@@ -1 +1 @@
-x
+y
\\ No newline at end of file
diff --git a/gone.ts b/gone.ts
deleted file mode 100644
--- a/gone.ts
+++ /dev/null
@@ -1,2 +0,0 @@
-a
-b
diff --git a/new.ts b/new.ts
new file mode 100644
--- /dev/null
+++ b/new.ts
@@ -0,0 +1,2 @@
+one
+two
`;

test("parseUnifiedDiff: line numbers, renames, new and deleted files", () => {
  const files = parseUnifiedDiff(GIT_DIFF);
  assert.equal(files.length, 4);
  const a = files[0];
  assert.equal(a.newPath, "src/a.ts");
  assert.deepEqual(a.newLines.get(2), { kind: "add", newLine: 2 });
  assert.deepEqual(a.newLines.get(3), { kind: "add", newLine: 3 });
  assert.deepEqual(a.newLines.get(4), { kind: "context", oldLine: 3, newLine: 4 });
  assert.deepEqual(a.removedLines.get(2), { kind: "del", oldLine: 2 });
  assert.deepEqual(a.removedLines.get(4), { kind: "del", oldLine: 4 });
  assert.deepEqual(a.newLines.get(22), { kind: "add", newLine: 22 });
  assert.deepEqual(a.newLines.get(23), { kind: "context", oldLine: 21, newLine: 23 });
  assert.equal(a.newLines.has(10), false);
  assert.equal(files[1].oldPath, "old.txt");
  assert.equal(files[1].newPath, "renamed.txt");
  assert.equal(files[1].newLines.get(1)?.kind, "add");
  assert.equal(files[2].newPath, null);
  assert.equal(files[2].removedLines.size, 2);
  assert.equal(files[3].oldPath, null);
  assert.equal(files[3].newLines.size, 2);
});

test("parseGitLabDiffs and parseBitbucketServerDiff", () => {
  const gl = parseGitLabDiffs([{ old_path: "a.ts", new_path: "a.ts", diff: "@@ -1,2 +1,2 @@\n ctx\n-x\n+y\n" }]);
  assert.deepEqual(gl[0].newLines.get(2), { kind: "add", newLine: 2 });
  assert.deepEqual(gl[0].newLines.get(1), { kind: "context", oldLine: 1, newLine: 1 });

  const bb = parseBitbucketServerDiff({
    diffs: [
      {
        source: { toString: "a.ts" },
        destination: { toString: "a.ts" },
        hunks: [
          {
            segments: [
              { type: "CONTEXT", lines: [{ source: 1, destination: 1 }] },
              { type: "REMOVED", lines: [{ source: 2, destination: 2 }] },
              { type: "ADDED", lines: [{ source: 3, destination: 2 }] },
            ],
          },
        ],
      },
    ],
  });
  assert.equal(bb[0].newPath, "a.ts");
  assert.equal(bb[0].newLines.get(2)?.kind, "add");
  assert.equal(bb[0].removedLines.get(2)?.kind, "del");
  assert.equal(bb[0].newLines.get(1)?.kind, "context");
});

test("parseReviewOutput", () => {
  assert.equal(parseReviewOutput(""), null);
  assert.equal(parseReviewOutput("not json"), null);
  assert.equal(parseReviewOutput("{}"), null);
  const out = parseReviewOutput(
    JSON.stringify({
      summary: " Looks good ",
      comments: [
        { path: "a.ts", line: 3, body: "Nit" },
        { path: "a.ts", line: "4", body: "Old", side: "old" },
        { path: "", line: 1, body: "x" },
        { path: "a.ts", line: 0, body: "x" },
        { path: "a.ts", line: 2 },
      ],
    }),
  );
  assert.ok(out);
  assert.equal(out.summary, "Looks good");
  assert.deepEqual(out.comments, [
    { path: "a.ts", line: 3, side: "new", body: "Nit" },
    { path: "a.ts", line: 4, side: "old", body: "Old" },
  ]);
});

test("anchorComments: inline when the line is in the diff, else the summary", () => {
  const files = parseUnifiedDiff(GIT_DIFF);
  const { inline, unanchored } = anchorComments(files, [
    { path: "src/a.ts", line: 2, side: "new", body: "added line" },
    { path: "./repo/src/a.ts", line: 4, side: "new", body: "context line, repo-prefixed path" },
    { path: "src/a.ts", line: 2, side: "old", body: "removed line" },
    { path: "src/a.ts", line: 10, side: "new", body: "outside the diff" },
    { path: "missing.ts", line: 1, side: "new", body: "no such file" },
    { path: "renamed.txt", line: 1, side: "new", body: "renamed" },
  ]);
  assert.deepEqual(inline.map((c) => [c.path, c.line.kind]), [
    ["src/a.ts", "add"],
    ["src/a.ts", "context"],
    ["src/a.ts", "del"],
    ["renamed.txt", "add"],
  ]);
  assert.deepEqual(unanchored.map((c) => c.body), ["outside the diff", "no such file"]);

  const capped = anchorComments(files, [
    { path: "src/a.ts", line: 2, side: "new", body: "1" },
    { path: "src/a.ts", line: 3, side: "new", body: "2" },
  ], 1);
  assert.equal(capped.inline.length, 1);
  assert.equal(capped.unanchored.length, 1);
});

test("buildSummaryBody", () => {
  const body = buildSummaryBody({
    summary: "**Verdict:** fine",
    unanchored: [{ path: "./x.ts", line: 9, side: "new", body: "Consider\nthis" }],
    inlineCount: 2,
    headSha: "abcdef1234567",
    previousSha: "1234567890",
  });
  assert.match(body, /^\*\*Verdict:\*\* fine/);
  assert.match(body, /### Other notes\n\n- \*\*`x\.ts` line 9\*\*: Consider this/);
  assert.match(body, /changes since `1234567` up to `abcdef1`/);
  assert.match(body, /2 inline comments/);
  assert.match(buildSummaryBody({ summary: "", unanchored: [], inlineCount: 0, headSha: "abc1234" }), /_Review finished\._[\s\S]*Automated review of `abc1234`/);
});

test("buildPolledReviewContext: marker, incremental scope, output file", () => {
  const ctx = buildPolledReviewContext({
    url: "https://github.com/o/r/pull/7",
    number: 7,
    title: "Add thing",
    author: "dev",
    sourceBranch: "feature",
    targetBranch: "main",
    headSha: "abc",
    previousSha: "def",
    instructions: "Focus on security.",
    outputFile: ".pr-review.json",
  });
  assert.ok(ctx.startsWith(REVIEW_PR_MARKER));
  assert.match(ctx, /git diff def\.\.HEAD/);
  assert.match(ctx, /Focus on security\./);
  assert.match(ctx, /\.pr-review\.json/);
  const first = buildPolledReviewContext({
    url: "u", number: 1, title: "", author: "", sourceBranch: "f", targetBranch: "main", headSha: "abc", previousSha: null, outputFile: ".pr-review.json",
    forkFetch: "git fetch origin pull/1/head:pr-1 && git checkout pr-1",
  });
  assert.match(first, /Review everything the pull request changes/);
  assert.match(first, /comes from a fork/);
});

test("hostForRepo", () => {
  assert.deepEqual(hostForRepo("github", "https://github.com/o/r", ""), { ok: true, host: { provider: "github", baseUrl: "" } });
  assert.equal(hostForRepo("github", "https://gitlab.com/o/r", "").ok, false);
  assert.equal(hostForRepo("github", "https://git.example.com/o/r", "").ok, false);
  assert.deepEqual(hostForRepo("gitlab", "git@code.example.com:g/p.git", ""), { ok: true, host: { provider: "gitlab", baseUrl: "https://code.example.com" } });
  assert.deepEqual(hostForRepo("gitlab", "https://gitlab.com/g/p", "https://gl.example.com"), { ok: true, host: { provider: "gitlab", baseUrl: "https://gl.example.com" } });
  assert.deepEqual(hostForRepo("bitbucket", "https://bitbucket.org/w/r", ""), { ok: true, host: { provider: "bitbucket", baseUrl: "" } });
  assert.equal(repoAliasFromUrl("git@github.com:o/my-repo.git"), "my-repo");
});
