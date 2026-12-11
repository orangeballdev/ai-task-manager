import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import {
  chooseCloneUrl,
  detectWebhookProvider,
  forkFetchInstruction,
  normalizeWebhookMode,
  parsePrWebhook,
  prReviewDedupeKey,
  verifyWebhookSecret,
} from "../pr-webhook";
import { resolveTemplate } from "../webhook-template";
import { buildPrWebhookReviewContext, REVIEW_PR_MARKER } from "../review-pr";

const sign = (body: string, secret: string) => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

test("verifyWebhookSecret: configured header, X-Gitlab-Token and HMAC signatures", () => {
  const body = '{"a":1}';
  const base = { rawBody: body, secret: "s3cret", secretHeader: "X-Webhook-Secret" };
  assert.equal(verifyWebhookSecret({ ...base, headers: { "x-webhook-secret": "s3cret" } }), true);
  assert.equal(verifyWebhookSecret({ ...base, headers: { "x-webhook-secret": "nope" } }), false);
  assert.equal(verifyWebhookSecret({ ...base, headers: { "x-gitlab-token": "s3cret" } }), true);
  // Bitbucket Cloud / Data Center
  assert.equal(verifyWebhookSecret({ ...base, headers: { "x-hub-signature": sign(body, "s3cret") } }), true);
  // GitHub
  assert.equal(verifyWebhookSecret({ ...base, headers: { "x-hub-signature-256": sign(body, "s3cret") } }), true);
  assert.equal(verifyWebhookSecret({ ...base, headers: { "x-hub-signature": sign(body + " ", "s3cret") } }), false);
  assert.equal(verifyWebhookSecret({ ...base, headers: { "x-hub-signature": sign(body, "other") } }), false);
  assert.equal(verifyWebhookSecret({ ...base, headers: {} }), false);
  assert.equal(verifyWebhookSecret({ ...base, secret: "", headers: { "x-webhook-secret": "" } }), false);
});

const gitlabMr = (attrs: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  object_kind: "merge_request",
  user: { username: "ada", name: "Ada" },
  project: { git_ssh_url: "git@gitlab.example.com:acme/api.git", git_http_url: "https://gitlab.example.com/acme/api.git" },
  object_attributes: {
    iid: 42,
    url: "https://gitlab.example.com/acme/api/-/merge_requests/42",
    title: "Add caching",
    description: "desc",
    source_branch: "feature/cache",
    target_branch: "main",
    source_project_id: 7,
    target_project_id: 7,
    last_commit: { id: "abc123" },
    ...attrs,
  },
  ...extra,
});
const GL = { "x-gitlab-event": "Merge Request Hook" };

test("GitLab: open and pushes are reviewed; edits, merges, drafts and other events are ignored", () => {
  const opened = parsePrWebhook(GL, gitlabMr({ action: "open" }));
  assert.equal(opened.kind, "review");
  if (opened.kind === "review") {
    assert.equal(opened.action, "opened");
    assert.equal(opened.pr.provider, "gitlab");
    assert.equal(opened.pr.number, 42);
    assert.equal(opened.pr.sourceBranch, "feature/cache");
    assert.equal(opened.pr.targetBranch, "main");
    assert.equal(opened.pr.headSha, "abc123");
    assert.equal(opened.pr.isFork, false);
    assert.equal(opened.pr.repo.ssh, "git@gitlab.example.com:acme/api.git");
    assert.equal(opened.pr.author, "ada");
  }
  const pushed = parsePrWebhook(GL, gitlabMr({ action: "update", oldrev: "0001" }));
  assert.equal(pushed.kind === "review" && pushed.action, "updated");
  assert.equal(parsePrWebhook(GL, gitlabMr({ action: "update" })).kind, "ignore");
  assert.equal(parsePrWebhook(GL, gitlabMr({ action: "merge" })).kind, "ignore");
  assert.equal(parsePrWebhook(GL, gitlabMr({ action: "open", draft: true })).kind, "ignore");
  const ready = parsePrWebhook(GL, gitlabMr({ action: "update" }, { changes: { draft: { previous: true, current: false } } }));
  assert.equal(ready.kind === "review" && ready.action, "opened");
  assert.equal(parsePrWebhook({ "x-gitlab-event": "Note Hook" }, { object_kind: "note" }).kind, "ignore");
  const fork = parsePrWebhook(GL, gitlabMr({ action: "open", source_project_id: 9 }));
  assert.equal(fork.kind === "review" && fork.pr.isFork, true);
});

const bbCloud = (key: string, pr: Record<string, unknown> = {}) => ({
  headers: { "x-event-key": key, "user-agent": "Bitbucket-Webhooks/2.0" },
  body: {
    repository: { full_name: "acme/api" },
    pullrequest: {
      id: 5,
      title: "Fix login",
      description: "",
      draft: false,
      links: { html: { href: "https://bitbucket.org/acme/api/pull-requests/5" } },
      author: { display_name: "Ada" },
      source: { branch: { name: "fix/login" }, commit: { hash: "deadbeef1234" }, repository: { full_name: "acme/api" } },
      destination: { branch: { name: "develop" }, repository: { full_name: "acme/api" } },
      ...pr,
    },
  },
});

test("Bitbucket Cloud: created/updated are reviewed with clone URLs; comments, merges and drafts ignored", () => {
  const { headers, body } = bbCloud("pullrequest:created");
  assert.equal(detectWebhookProvider(headers), "bitbucket-cloud");
  const r = parsePrWebhook(headers, body);
  assert.equal(r.kind, "review");
  if (r.kind === "review") {
    assert.equal(r.pr.number, 5);
    assert.equal(r.pr.url, "https://bitbucket.org/acme/api/pull-requests/5");
    assert.deepEqual(r.pr.repo, { https: "https://bitbucket.org/acme/api.git", ssh: "git@bitbucket.org:acme/api.git" });
    assert.equal(r.pr.sourceBranch, "fix/login");
    assert.equal(r.pr.targetBranch, "develop");
    assert.equal(r.pr.isFork, false);
  }
  const u = bbCloud("pullrequest:updated");
  assert.equal(parsePrWebhook(u.headers, u.body).kind === "review", true);
  for (const key of ["pullrequest:comment_created", "pullrequest:fulfilled", "repo:push"]) {
    const x = bbCloud(key);
    assert.equal(parsePrWebhook(x.headers, x.body).kind, "ignore", key);
  }
  const d = bbCloud("pullrequest:created", { draft: true });
  assert.equal(parsePrWebhook(d.headers, d.body).kind, "ignore");
  const f = bbCloud("pullrequest:created", {
    source: { branch: { name: "patch" }, commit: { hash: "1" }, repository: { full_name: "someone/api" } },
  });
  const fr = parsePrWebhook(f.headers, f.body);
  assert.equal(fr.kind === "review" && fr.pr.isFork, true);
  if (fr.kind === "review") assert.match(forkFetchInstruction(fr.pr), /^git fetch https:\/\/bitbucket.org\/someone\/api.git patch:pr-5/);
});

test("Bitbucket Data Center: pr:opened / pr:from_ref_updated, ping ignored", () => {
  const body = {
    pullRequest: {
      id: 12,
      title: "Bump deps",
      description: "",
      links: { self: [{ href: "https://bb.example.com/projects/ACME/repos/api/pull-requests/12" }] },
      author: { user: { name: "ada", displayName: "Ada L" } },
      fromRef: {
        id: "refs/heads/chore/deps",
        displayId: "chore/deps",
        latestCommit: "cafe",
        repository: { slug: "api", project: { key: "ACME" }, links: { clone: [{ name: "http", href: "https://bb.example.com/scm/acme/api.git" }, { name: "ssh", href: "ssh://git@bb.example.com:7999/acme/api.git" }] } },
      },
      toRef: {
        id: "refs/heads/master",
        displayId: "master",
        repository: { slug: "api", project: { key: "ACME" }, links: { clone: [{ name: "http", href: "https://bb.example.com/scm/acme/api.git" }, { name: "ssh", href: "ssh://git@bb.example.com:7999/acme/api.git" }] } },
      },
    },
  };
  const opened = parsePrWebhook({ "x-event-key": "pr:opened" }, body);
  assert.equal(opened.kind, "review");
  if (opened.kind === "review") {
    assert.equal(opened.pr.provider, "bitbucket-server");
    assert.equal(opened.pr.sourceBranch, "chore/deps");
    assert.equal(opened.pr.targetBranch, "master");
    assert.equal(opened.pr.repo.ssh, "ssh://git@bb.example.com:7999/acme/api.git");
    assert.equal(opened.pr.author, "Ada L");
  }
  assert.equal(parsePrWebhook({ "x-event-key": "pr:from_ref_updated" }, body).kind, "review");
  assert.equal(parsePrWebhook({ "x-event-key": "pr:modified" }, body).kind, "ignore");
  assert.equal(parsePrWebhook({ "x-event-key": "diagnostics:ping" }, {}).kind, "ignore");
});

test("GitHub: opened/synchronize reviewed, closed ignored, ping ignored", () => {
  const body = (action: string, draft = false) => ({
    action,
    pull_request: {
      number: 3,
      html_url: "https://github.com/acme/api/pull/3",
      title: "T",
      body: "",
      draft,
      user: { login: "ada" },
      head: { ref: "feat", sha: "f00", repo: { full_name: "acme/api", clone_url: "https://github.com/acme/api.git", ssh_url: "git@github.com:acme/api.git" } },
      base: { ref: "main", repo: { full_name: "acme/api", clone_url: "https://github.com/acme/api.git", ssh_url: "git@github.com:acme/api.git" } },
    },
  });
  const h = { "x-github-event": "pull_request" };
  assert.equal(parsePrWebhook(h, body("opened")).kind, "review");
  const s = parsePrWebhook(h, body("synchronize"));
  assert.equal(s.kind === "review" && s.action, "updated");
  assert.equal(parsePrWebhook(h, body("closed")).kind, "ignore");
  assert.equal(parsePrWebhook(h, body("opened", true)).kind, "ignore");
  assert.equal(parsePrWebhook({ "x-github-event": "ping" }, {}).kind, "ignore");
});

test("unknown senders and incomplete payloads are ignored", () => {
  assert.equal(parsePrWebhook({}, { hello: 1 }).kind, "ignore");
  assert.equal(parsePrWebhook(GL, { object_kind: "merge_request", object_attributes: { action: "open" } }).kind, "ignore");
});

test("chooseCloneUrl, dedupe key and mode", () => {
  const urls = { https: "https://h/a.git", ssh: "git@h:a.git" };
  assert.equal(chooseCloneUrl(urls, true), "git@h:a.git");
  assert.equal(chooseCloneUrl(urls, false), "https://h/a.git");
  assert.equal(chooseCloneUrl({ ssh: "git@h:a.git" }, false), "git@h:a.git");
  assert.equal(chooseCloneUrl({}, true), null);
  assert.equal(prReviewDedupeKey({ url: "https://x/pr/1", number: 1, headSha: "abc", repo: {} }), "https://x/pr/1@abc");
  assert.equal(normalizeWebhookMode("pr_review"), "pr_review");
  assert.equal(normalizeWebhookMode("whatever"), "task");
});

test("templates can read {{pr.*}}; the review context carries the marker last", () => {
  assert.equal(resolveTemplate("Review #{{pr.number}} {{pr.title}} {{body.x}}", { body: { x: "y" }, headers: {}, pr: { number: 4, title: "T" } }), "Review #4 T y");
  const ctx = buildPrWebhookReviewContext({
    url: "https://x/pr/4", number: 4, title: "T", author: "ada", sourceBranch: "feat", targetBranch: "main", action: "opened",
  });
  assert.ok(ctx.startsWith(REVIEW_PR_MARKER));
  assert.match(ctx, /Don't change, commit or push anything/);
  assert.match(ctx, /git fetch origin main/);
  const fork = buildPrWebhookReviewContext({
    url: "u", number: 4, title: "", author: "", sourceBranch: "feat", targetBranch: "main", action: "updated", forkFetch: "git fetch origin pull/4/head:pr-4",
  });
  assert.match(fork, /comes from a fork/);
  assert.match(fork, /New commits were pushed/);
});
