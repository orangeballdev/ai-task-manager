// Pure handling of incoming webhooks (src/app/api/webhooks/receive/[slug]/route.ts):
// checking the shared secret or HMAC signature, and turning GitHub / GitLab / Bitbucket
// Cloud / Bitbucket Data Center pull request events into "review this PR" or "ignore".
// Unit-tested in src/lib/__tests__/pr-webhook.test.ts.
import { createHmac, timingSafeEqual } from "crypto";

export type Headers = Record<string, string>; // lower-cased names

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/**
 * Whether a delivery carries the webhook's secret, in any of the forms providers send:
 * - the configured header holding the secret itself (default X-Webhook-Secret), or
 *   GitLab's X-Gitlab-Token;
 * - an HMAC-SHA256 of the raw body keyed with the secret: GitHub's X-Hub-Signature-256
 *   and Bitbucket Cloud / Data Center's X-Hub-Signature ("sha256=<hex>").
 */
export function verifyWebhookSecret(opts: {
  headers: Headers;
  rawBody: string;
  secret: string;
  secretHeader: string;
}): boolean {
  const { headers, rawBody, secret } = opts;
  if (!secret) return false;
  for (const name of [opts.secretHeader.toLowerCase(), "x-gitlab-token"]) {
    const v = headers[name];
    if (v && safeEqual(v, secret)) return true;
  }
  for (const name of ["x-hub-signature-256", "x-hub-signature"]) {
    const v = headers[name];
    const m = v?.match(/^sha256=([0-9a-f]{64})$/i);
    if (m) {
      const expected = createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
      if (safeEqual(m[1].toLowerCase(), expected)) return true;
    }
  }
  return false;
}

export type PrProvider = "github" | "gitlab" | "bitbucket-cloud" | "bitbucket-server";

export interface PullRequestInfo {
  provider: PrProvider;
  number: number;
  /** The PR's web page. */
  url: string;
  title: string;
  description: string;
  author: string;
  sourceBranch: string;
  targetBranch: string;
  /** Head commit of the source branch (full or abbreviated). */
  headSha: string;
  /** The source branch lives in another repository (a fork). */
  isFork: boolean;
  /** Clone URLs of the repository the PR targets (where comments go). */
  repo: { https?: string; ssh?: string };
  /** Clone URLs of the fork, when isFork. */
  sourceRepo?: { https?: string; ssh?: string };
}

export type PrWebhookResult =
  | { kind: "review"; action: "opened" | "updated"; pr: PullRequestInfo }
  | { kind: "ignore"; reason: string };

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const str = (v: unknown): string => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
const num = (v: unknown): number => (typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v) ? Number(v) : NaN);

function ignore(reason: string): PrWebhookResult {
  return { kind: "ignore", reason };
}

/** Which provider sent this delivery, from its event headers. */
export function detectWebhookProvider(headers: Headers): PrProvider | null {
  if (headers["x-github-event"]) return "github";
  if (headers["x-gitlab-event"]) return "gitlab";
  const key = headers["x-event-key"] ?? "";
  if (key.startsWith("pullrequest:") || /^Bitbucket-Webhooks/i.test(headers["user-agent"] ?? "")) {
    return "bitbucket-cloud";
  }
  if (key.startsWith("pr:") || key.startsWith("diagnostics:") || key.startsWith("repo:")) return "bitbucket-server";
  return null;
}

function github(headers: Headers, body: Obj): PrWebhookResult {
  const event = headers["x-github-event"];
  if (event === "ping") return ignore("ping");
  if (event !== "pull_request") return ignore(`GitHub event "${event}" isn't a pull request event`);
  const action = str(body.action);
  const pr = obj(body.pull_request);
  const opened = action === "opened" || action === "reopened" || action === "ready_for_review";
  const updated = action === "synchronize";
  if (!opened && !updated) return ignore(`pull request ${action || "event"}`);
  if (pr.draft === true) return ignore("draft pull request");
  const head = obj(pr.head);
  const base = obj(pr.base);
  const headRepo = obj(head.repo);
  const baseRepo = obj(base.repo);
  return {
    kind: "review",
    action: opened ? "opened" : "updated",
    pr: {
      provider: "github",
      number: num(pr.number),
      url: str(pr.html_url),
      title: str(pr.title),
      description: str(pr.body),
      author: str(obj(pr.user).login),
      sourceBranch: str(head.ref),
      targetBranch: str(base.ref),
      headSha: str(head.sha),
      isFork: !!headRepo.full_name && headRepo.full_name !== baseRepo.full_name,
      repo: { https: str(baseRepo.clone_url) || undefined, ssh: str(baseRepo.ssh_url) || undefined },
      sourceRepo: { https: str(headRepo.clone_url) || undefined, ssh: str(headRepo.ssh_url) || undefined },
    },
  };
}

function gitlab(headers: Headers, body: Obj): PrWebhookResult {
  if (str(body.object_kind) !== "merge_request") {
    return ignore(`GitLab event "${headers["x-gitlab-event"]}" isn't a merge request event`);
  }
  const mr = obj(body.object_attributes);
  const action = str(mr.action);
  const changes = obj(body.changes);
  const draftChange = obj(changes.draft ?? changes.work_in_progress);
  const becameReady = action === "update" && draftChange.previous === true && draftChange.current === false;
  const opened = action === "open" || action === "reopen" || becameReady;
  // "update" fires for title/label/assignee edits too; oldrev is only set when commits were pushed.
  const updated = action === "update" && !!str(mr.oldrev);
  if (!opened && !updated) return ignore(action === "update" ? "merge request edited without new commits" : `merge request ${action || "event"}`);
  if (mr.draft === true || mr.work_in_progress === true) return ignore("draft merge request");
  const project = obj(body.project);
  const target = obj(mr.target);
  const source = obj(mr.source);
  const isFork = mr.source_project_id !== undefined && mr.source_project_id !== mr.target_project_id;
  return {
    kind: "review",
    action: opened ? "opened" : "updated",
    pr: {
      provider: "gitlab",
      number: num(mr.iid),
      url: str(mr.url),
      title: str(mr.title),
      description: str(mr.description),
      author: str(obj(body.user).username) || str(obj(body.user).name),
      sourceBranch: str(mr.source_branch),
      targetBranch: str(mr.target_branch),
      headSha: str(obj(mr.last_commit).id),
      isFork,
      repo: {
        https: str(project.git_http_url) || str(target.git_http_url) || undefined,
        ssh: str(project.git_ssh_url) || str(target.git_ssh_url) || undefined,
      },
      sourceRepo: { https: str(source.git_http_url) || undefined, ssh: str(source.git_ssh_url) || undefined },
    },
  };
}

function bitbucketCloud(headers: Headers, body: Obj): PrWebhookResult {
  const key = headers["x-event-key"] ?? "";
  const opened = key === "pullrequest:created";
  // Also fires for title/description edits: the head-commit dedupe in the receiver
  // drops those, since they don't move the source commit.
  const updated = key === "pullrequest:updated";
  if (!opened && !updated) return ignore(`Bitbucket event "${key}" isn't a new or updated pull request`);
  const pr = obj(body.pullrequest);
  if (pr.draft === true) return ignore("draft pull request");
  const source = obj(pr.source);
  const dest = obj(pr.destination);
  const destRepo = str(obj(dest.repository).full_name) || str(obj(body.repository).full_name);
  const srcRepo = str(obj(source.repository).full_name) || destRepo;
  const cloud = (name: string) => (name ? { https: `https://bitbucket.org/${name}.git`, ssh: `git@bitbucket.org:${name}.git` } : {});
  return {
    kind: "review",
    action: opened ? "opened" : "updated",
    pr: {
      provider: "bitbucket-cloud",
      number: num(pr.id),
      url: str(obj(obj(pr.links).html).href),
      title: str(pr.title),
      description: str(pr.description),
      author: str(obj(pr.author).display_name) || str(obj(pr.author).nickname),
      sourceBranch: str(obj(source.branch).name),
      targetBranch: str(obj(dest.branch).name),
      headSha: str(obj(source.commit).hash),
      isFork: srcRepo !== destRepo,
      repo: cloud(destRepo),
      sourceRepo: cloud(srcRepo),
    },
  };
}

function serverCloneUrls(repo: Obj): { https?: string; ssh?: string } {
  const clone = obj(repo.links).clone;
  const out: { https?: string; ssh?: string } = {};
  if (Array.isArray(clone)) {
    for (const c of clone.map(obj)) {
      if (str(c.name) === "ssh") out.ssh = str(c.href);
      else if (str(c.name) === "http" || str(c.name) === "https") out.https = str(c.href);
    }
  }
  return out;
}

function bitbucketServer(headers: Headers, body: Obj): PrWebhookResult {
  const key = headers["x-event-key"] ?? "";
  if (key === "diagnostics:ping") return ignore("ping");
  const opened = key === "pr:opened";
  const updated = key === "pr:from_ref_updated";
  if (!opened && !updated) return ignore(`Bitbucket event "${key}" isn't a new or updated pull request`);
  const pr = obj(body.pullRequest);
  if (pr.draft === true) return ignore("draft pull request");
  const from = obj(pr.fromRef);
  const to = obj(pr.toRef);
  const fromRepo = obj(from.repository);
  const toRepo = obj(to.repository);
  const repoKey = (r: Obj) => `${str(obj(r.project).key)}/${str(r.slug)}`;
  const self = obj(pr.links).self;
  const author = obj(obj(pr.author).user);
  return {
    kind: "review",
    action: opened ? "opened" : "updated",
    pr: {
      provider: "bitbucket-server",
      number: num(pr.id),
      url: Array.isArray(self) ? str(obj(self[0]).href) : "",
      title: str(pr.title),
      description: str(pr.description),
      author: str(author.displayName) || str(author.name),
      sourceBranch: str(from.displayId) || str(from.id).replace(/^refs\/heads\//, ""),
      targetBranch: str(to.displayId) || str(to.id).replace(/^refs\/heads\//, ""),
      headSha: str(from.latestCommit),
      isFork: repoKey(fromRepo) !== repoKey(toRepo),
      repo: serverCloneUrls(toRepo),
      sourceRepo: serverCloneUrls(fromRepo),
    },
  };
}

/**
 * Classifies a delivery for a "pull request review" webhook. New PRs (and drafts marked
 * ready) are reviewed; pushes to an open PR are "updated"; everything else — comments,
 * merges, edits without new commits, drafts, pings, other events — is ignored.
 */
export function parsePrWebhook(headers: Headers, body: unknown): PrWebhookResult {
  const b = obj(body);
  const provider = detectWebhookProvider(headers);
  let result: PrWebhookResult;
  switch (provider) {
    case "github":
      result = github(headers, b);
      break;
    case "gitlab":
      result = gitlab(headers, b);
      break;
    case "bitbucket-cloud":
      result = bitbucketCloud(headers, b);
      break;
    case "bitbucket-server":
      result = bitbucketServer(headers, b);
      break;
    default:
      return ignore("not a GitHub, GitLab or Bitbucket pull request event");
  }
  if (result.kind === "review") {
    const { pr } = result;
    if (!Number.isFinite(pr.number) || !pr.sourceBranch || !(pr.repo.https || pr.repo.ssh)) {
      return ignore("pull request payload is missing its number, branch or repository");
    }
  }
  return result;
}

/** The clone URL to use: SSH when there are SSH keys to use and the provider gave one, else HTTPS. */
export function chooseCloneUrl(urls: { https?: string; ssh?: string }, preferSsh: boolean): string | null {
  return (preferSsh ? urls.ssh || urls.https : urls.https || urls.ssh) ?? null;
}

/** Identifies one reviewable state of a PR, so redeliveries don't queue a second review. */
export function prReviewDedupeKey(pr: Pick<PullRequestInfo, "url" | "number" | "headSha" | "repo">): string {
  const id = pr.url || `${pr.repo.https ?? pr.repo.ssh}#${pr.number}`;
  return `${id}@${pr.headSha || "unknown"}`.slice(0, 500);
}

/** How the agent gets the PR's code when it comes from a fork (the clone is of the target repo). */
export function forkFetchInstruction(pr: PullRequestInfo): string {
  switch (pr.provider) {
    case "github":
      return `git fetch origin pull/${pr.number}/head:pr-${pr.number} && git checkout pr-${pr.number}`;
    case "gitlab":
      return `git fetch origin merge-requests/${pr.number}/head:mr-${pr.number} && git checkout mr-${pr.number}`;
    case "bitbucket-server":
      return `git fetch origin refs/pull-requests/${pr.number}/from:pr-${pr.number} && git checkout pr-${pr.number}`;
    case "bitbucket-cloud": {
      const src = pr.sourceRepo?.https ?? pr.sourceRepo?.ssh;
      return src
        ? `git fetch ${src} ${pr.sourceBranch}:pr-${pr.number} && git checkout pr-${pr.number}`
        : `git checkout ${pr.sourceBranch}`;
    }
  }
}

/** "assistant": the delivery starts a platform-assistant conversation (src/lib/webhook-assistant.ts). */
export type WebhookMode = "task" | "pr_review" | "assistant";

export function normalizeWebhookMode(value: unknown): WebhookMode {
  return value === "pr_review" || value === "assistant" ? value : "task";
}
