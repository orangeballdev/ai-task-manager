// Pure logic for the scheduled pull request review integrations (Settings → Integrations →
// GitHub / GitLab / Bitbucket): config normalisation, turning each host's "open pull
// requests" API response into one shape, deciding which PRs need a review, parsing PR diffs,
// anchoring the agent's line comments on lines the diff actually contains, and building the
// summary comment. Unit-tested in src/lib/__tests__/pr-review-integrations.test.ts; the
// polling, task creation and API calls live in pr-review-runtime.ts / pr-review-hosts.ts.
import type { PrHostProvider } from "./pr-creator";

// ---- Integrations & config -------------------------------------------------------------

export type GitHostIntegrationId = "github" | "gitlab" | "bitbucket";

export const GIT_HOST_INTEGRATIONS: ReadonlyArray<{ id: GitHostIntegrationId; name: string; provider: PrHostProvider }> = [
  { id: "github", name: "GitHub", provider: "github" },
  { id: "gitlab", name: "GitLab", provider: "gitlab" },
  { id: "bitbucket", name: "Bitbucket", provider: "bitbucket" },
];

export function isGitHostIntegrationId(id: string): id is GitHostIntegrationId {
  return id === "github" || id === "gitlab" || id === "bitbucket";
}

export const DEFAULT_POLL_MINUTES = 10;
export const MIN_POLL_MINUTES = 5;
export const MAX_POLL_MINUTES = 24 * 60;
/** Reviews queued per integration per poll, so enabling it on a busy repo doesn't flood the queue. */
export const MAX_REVIEWS_PER_POLL = 20;
/** Inline comments posted per review; anything beyond goes in the summary. */
export const MAX_INLINE_COMMENTS = 50;

export interface PrReviewIntegrationConfig {
  /** Access token for this host; empty = the Settings → Git token. */
  token?: string;
  /** API base for self-hosted GitLab or Bitbucket Data Center ("" = derived from the repo URL). */
  baseUrl: string;
  /** Repository URLs whose pull requests are watched. */
  repos: string[];
  /** The "PR review" capability. */
  prReview: boolean;
  pollMinutes: number;
  /** Leave draft pull requests alone until they're marked ready. */
  skipDrafts: boolean;
  /** Extra instructions for every review (house style, what to focus on). */
  instructions: string;
  /** The account that set the integration up: review tasks belong to it (and use its SSH keys). */
  ownerUserId?: string;
}

/** Repository URLs from a textarea or list: one per line (or comma-separated), trimmed, deduplicated. */
export function parseRepoList(value: unknown): string[] {
  const items = Array.isArray(value) ? value.map(String) : typeof value === "string" ? value.split(/[\n,]/) : [];
  const out: string[] = [];
  for (const raw of items) {
    const url = raw.trim().replace(/\/+$/, "");
    if (url && !out.includes(url)) out.push(url);
  }
  return out;
}

export function clampPollMinutes(value: unknown): number {
  const n = typeof value === "number" ? value : typeof value === "string" ? parseInt(value, 10) : NaN;
  if (!Number.isFinite(n)) return DEFAULT_POLL_MINUTES;
  return Math.min(MAX_POLL_MINUTES, Math.max(MIN_POLL_MINUTES, Math.round(n)));
}

export function normalizePrReviewConfig(raw: Record<string, unknown> | null | undefined): PrReviewIntegrationConfig {
  const c = raw ?? {};
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  return {
    token: str(c.token) || undefined,
    baseUrl: str(c.baseUrl).replace(/\/+$/, ""),
    repos: parseRepoList(c.repos),
    prReview: c.prReview !== false,
    pollMinutes: clampPollMinutes(c.pollMinutes),
    skipDrafts: c.skipDrafts !== false,
    instructions: str(c.instructions),
    ownerUserId: str(c.ownerUserId) || undefined,
  };
}

/** Whether an integration's poll is due. */
export function isPollDue(lastPolledAt: Date | null | undefined, pollMinutes: number, now: Date): boolean {
  return !lastPolledAt || now.getTime() - lastPolledAt.getTime() >= pollMinutes * 60_000;
}

// ---- Open pull requests ----------------------------------------------------------------

export interface OpenPr {
  number: number;
  url: string;
  title: string;
  author: string;
  sourceBranch: string;
  targetBranch: string;
  /** Head commit (Bitbucket Cloud abbreviates it to 12 characters). */
  headSha: string;
  draft: boolean;
  /** The source branch lives in another repository. */
  isFork: boolean;
  /** Clone URL of the fork, when isFork and the host says. */
  sourceCloneUrl?: string;
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const s = (v: unknown): string => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
const n = (v: unknown): number => (typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v) ? Number(v) : NaN);

function valid(pr: OpenPr): boolean {
  return Number.isFinite(pr.number) && !!pr.sourceBranch && !!pr.headSha;
}

/** GET /repos/{owner}/{repo}/pulls?state=open */
export function parseGitHubPulls(body: unknown): OpenPr[] {
  return arr(body).map((item) => {
    const pr = obj(item);
    const head = obj(pr.head);
    const base = obj(pr.base);
    const headRepo = obj(head.repo);
    const baseRepo = obj(base.repo);
    const isFork = !!s(headRepo.full_name) && s(headRepo.full_name) !== s(baseRepo.full_name);
    return {
      number: n(pr.number),
      url: s(pr.html_url),
      title: s(pr.title),
      author: s(obj(pr.user).login),
      sourceBranch: s(head.ref),
      targetBranch: s(base.ref),
      headSha: s(head.sha),
      draft: pr.draft === true,
      isFork,
      sourceCloneUrl: isFork ? s(headRepo.clone_url) || undefined : undefined,
    };
  }).filter(valid);
}

/** GET /projects/:id/merge_requests?state=opened */
export function parseGitLabMergeRequests(body: unknown): OpenPr[] {
  return arr(body).map((item) => {
    const mr = obj(item);
    const isFork = mr.source_project_id !== undefined && mr.source_project_id !== mr.target_project_id;
    return {
      number: n(mr.iid),
      url: s(mr.web_url),
      title: s(mr.title),
      author: s(obj(mr.author).username) || s(obj(mr.author).name),
      sourceBranch: s(mr.source_branch),
      targetBranch: s(mr.target_branch),
      headSha: s(mr.sha),
      draft: mr.draft === true || mr.work_in_progress === true,
      isFork,
    };
  }).filter(valid);
}

/** GET /2.0/repositories/{workspace}/{repo}/pullrequests?state=OPEN (the `values` page). */
export function parseBitbucketCloudPullRequests(body: unknown): OpenPr[] {
  return arr(obj(body).values).map((item) => {
    const pr = obj(item);
    const source = obj(pr.source);
    const dest = obj(pr.destination);
    const srcRepo = s(obj(source.repository).full_name);
    const destRepo = s(obj(dest.repository).full_name);
    const isFork = !!srcRepo && !!destRepo && srcRepo !== destRepo;
    return {
      number: n(pr.id),
      url: s(obj(obj(pr.links).html).href),
      title: s(pr.title),
      author: s(obj(pr.author).display_name) || s(obj(pr.author).nickname),
      sourceBranch: s(obj(source.branch).name),
      targetBranch: s(obj(dest.branch).name),
      headSha: s(obj(source.commit).hash),
      draft: pr.draft === true,
      isFork,
      sourceCloneUrl: isFork ? `https://bitbucket.org/${srcRepo}.git` : undefined,
    };
  }).filter(valid);
}

/** GET /rest/api/1.0/projects/{key}/repos/{slug}/pull-requests?state=OPEN (the `values` page). */
export function parseBitbucketServerPullRequests(body: unknown): OpenPr[] {
  return arr(obj(body).values).map((item) => {
    const pr = obj(item);
    const from = obj(pr.fromRef);
    const to = obj(pr.toRef);
    const repoKey = (ref: Obj) => {
      const repo = obj(ref.repository);
      return `${s(obj(repo.project).key)}/${s(repo.slug)}`;
    };
    const user = obj(obj(pr.author).user);
    return {
      number: n(pr.id),
      url: s(obj(arr(obj(pr.links).self)[0]).href),
      title: s(pr.title),
      author: s(user.displayName) || s(user.name),
      sourceBranch: s(from.displayId) || s(from.id).replace(/^refs\/heads\//, ""),
      targetBranch: s(to.displayId) || s(to.id).replace(/^refs\/heads\//, ""),
      headSha: s(from.latestCommit),
      draft: pr.draft === true,
      isFork: repoKey(from) !== "/" && repoKey(from) !== repoKey(to),
    };
  }).filter(valid);
}

// ---- Deciding what to review -----------------------------------------------------------

export type TrackStatus = "open" | "merged" | "closed";

export interface TrackedPr {
  prNumber: number;
  status: TrackStatus;
  lastReviewedSha: string | null;
  pendingSha: string | null;
  pendingTaskId: string | null;
  failedSha: string | null;
}

/** Same commit, allowing for abbreviated hashes (Bitbucket Cloud's are 12 characters). */
export function sameCommit(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  if (x === y) return true;
  return Math.min(x.length, y.length) >= 7 && (x.startsWith(y) || y.startsWith(x));
}

export interface ReviewPlan {
  /** PRs to queue a review for, with the commit last reviewed (null = review the whole PR). */
  review: Array<{ pr: OpenPr; previousSha: string | null }>;
  /** Tracked PRs that were open and no longer are: check whether they were merged. */
  gone: number[];
}

/**
 * Which open PRs have changes nobody reviewed yet: the head commit isn't the one last
 * reviewed, isn't being reviewed right now and didn't already fail a review (a new push
 * retries). Merged PRs are never reviewed again; a closed PR that reappears is.
 */
export function planReviews(open: OpenPr[], tracked: TrackedPr[], opts: { skipDrafts: boolean; limit?: number }): ReviewPlan {
  const byNumber = new Map(tracked.map((t) => [t.prNumber, t]));
  const openNumbers = new Set(open.map((p) => p.number));
  const review: ReviewPlan["review"] = [];
  for (const pr of open) {
    const t = byNumber.get(pr.number);
    if (t?.status === "merged") continue;
    if (opts.skipDrafts && pr.draft) continue;
    if (t?.pendingTaskId) continue;
    if (t && (sameCommit(pr.headSha, t.lastReviewedSha) || sameCommit(pr.headSha, t.failedSha))) continue;
    review.push({ pr, previousSha: t?.lastReviewedSha ?? null });
  }
  const gone = tracked.filter((t) => t.status === "open" && !openNumbers.has(t.prNumber)).map((t) => t.prNumber);
  return { review: review.slice(0, opts.limit ?? MAX_REVIEWS_PER_POLL), gone };
}

/** Task statuses after which a review task will never post anything. */
const FINISHED_STATUSES = new Set(["completed", "no_changes", "failed", "killed", "timedout", "backlog"]);

export function isFinishedTaskStatus(status: string | null | undefined): boolean {
  return !status || FINISHED_STATUSES.has(status);
}

// ---- Diffs -----------------------------------------------------------------------------

export interface DiffLine {
  kind: "add" | "context" | "del";
  oldLine?: number;
  newLine?: number;
}

export interface DiffFile {
  oldPath: string | null;
  newPath: string | null;
  /** New-side line number → the line (added or unchanged context). */
  newLines: Map<number, DiffLine>;
  /** Old-side line number → the removed line. */
  removedLines: Map<number, DiffLine>;
}

function emptyFile(oldPath: string | null, newPath: string | null): DiffFile {
  return { oldPath, newPath, newLines: new Map(), removedLines: new Map() };
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** Adds the lines of one or more hunks ("@@ -a,b +c,d @@" onwards) to `file`. */
export function addHunks(file: DiffFile, hunkText: string): void {
  const lines = hunkText.split("\n");
  let oldLine = 0;
  let newLine = 0;
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of lines) {
    const h = line.match(HUNK);
    if (h) {
      oldLine = Number(h[1]);
      oldLeft = h[2] === undefined ? 1 : Number(h[2]);
      newLine = Number(h[3]);
      newLeft = h[4] === undefined ? 1 : Number(h[4]);
      continue;
    }
    if (oldLeft <= 0 && newLeft <= 0) continue;
    const c = line[0];
    if (c === "+") {
      file.newLines.set(newLine, { kind: "add", newLine });
      newLine++;
      newLeft--;
    } else if (c === "-") {
      file.removedLines.set(oldLine, { kind: "del", oldLine });
      oldLine++;
      oldLeft--;
    } else if (c === " " || (line === "" && oldLeft > 0 && newLeft > 0)) {
      file.newLines.set(newLine, { kind: "context", oldLine, newLine });
      oldLine++;
      newLine++;
      oldLeft--;
      newLeft--;
    }
    // "\ No newline at end of file" and anything else: skipped.
  }
}

function stripPrefix(path: string, prefix: "a/" | "b/"): string | null {
  const p = path.replace(/\t.*$/, "").trim().replace(/^"(.*)"$/, "$1");
  if (p === "/dev/null") return null;
  return p.startsWith(prefix) ? p.slice(2) : p;
}

/** A `git diff` style unified diff (GitHub's .diff, Bitbucket Cloud's /diff). */
export function parseUnifiedDiff(text: string): DiffFile[] {
  const files: DiffFile[] = [];
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let current: DiffFile | null = null;
  let hunk: string[] = [];
  const flush = () => {
    if (current && hunk.length) addHunks(current, hunk.join("\n"));
    hunk = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("diff --git ")) {
      flush();
      const m = line.match(/^diff --git a\/(.+) b\/(.+)$/);
      current = emptyFile(m ? m[1] : null, m ? m[2] : null);
      files.push(current);
      continue;
    }
    if (line.startsWith("--- ") && (hunk.length === 0 || !current) && lines[i + 1]?.startsWith("+++ ")) {
      flush();
      if (!current) {
        current = emptyFile(null, null);
        files.push(current);
      }
      current.oldPath = stripPrefix(line.slice(4), "a/");
      current.newPath = stripPrefix(lines[i + 1].slice(4), "b/");
      i++;
      continue;
    }
    if (!current) continue;
    if (line.startsWith("rename from ")) current.oldPath = line.slice(12);
    else if (line.startsWith("rename to ")) current.newPath = line.slice(10);
    else if (line.startsWith("new file mode")) current.oldPath = null;
    else if (line.startsWith("deleted file mode")) current.newPath = null;
    else if (HUNK.test(line) || hunk.length) hunk.push(line);
  }
  flush();
  return files;
}

/** GitLab's GET /merge_requests/:iid/diffs (or /changes → .changes): one entry per file, hunks only. */
export function parseGitLabDiffs(body: unknown): DiffFile[] {
  return arr(body).map((item) => {
    const d = obj(item);
    const file = emptyFile(d.new_file === true ? null : s(d.old_path) || null, d.deleted_file === true ? null : s(d.new_path) || null);
    addHunks(file, s(d.diff));
    return file;
  });
}

/** Bitbucket Data Center's GET /pull-requests/{id}/diff (JSON). */
export function parseBitbucketServerDiff(body: unknown): DiffFile[] {
  return arr(obj(body).diffs).map((item) => {
    const d = obj(item);
    const path = (v: unknown) => s(obj(v).toString) || null;
    const file = emptyFile(path(d.source), path(d.destination));
    for (const h of arr(d.hunks)) {
      for (const seg of arr(obj(h).segments)) {
        const type = s(obj(seg).type);
        for (const l of arr(obj(seg).lines)) {
          const oldLine = n(obj(l).source);
          const newLine = n(obj(l).destination);
          if (type === "ADDED") file.newLines.set(newLine, { kind: "add", newLine });
          else if (type === "REMOVED") file.removedLines.set(oldLine, { kind: "del", oldLine });
          else if (type === "CONTEXT") file.newLines.set(newLine, { kind: "context", oldLine, newLine });
        }
      }
    }
    return file;
  });
}

// ---- The agent's review and where its comments go ---------------------------------------

/** File the review agent writes at the workspace root (outside every repo, never committed). */
export const REVIEW_OUTPUT_FILE = ".pr-review.json";

export interface ReviewComment {
  path: string;
  /** Line in the new version of the file, or in the old one when side is "old" (a removed line). */
  line: number;
  side: "new" | "old";
  body: string;
}

export interface ReviewOutput {
  summary: string;
  comments: ReviewComment[];
}

/** The agent's `.pr-review.json`; null when missing or unusable. Bad comments are dropped. */
export function parseReviewOutput(raw: string | null | undefined): ReviewOutput | null {
  if (!raw?.trim()) return null;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  const o = obj(data);
  const comments: ReviewComment[] = [];
  for (const item of arr(o.comments)) {
    const c = obj(item);
    const path = s(c.path ?? c.file).trim();
    const line = n(c.line);
    const body = s(c.body ?? c.comment).trim();
    if (!path || !Number.isFinite(line) || line < 1 || !body) continue;
    comments.push({ path, line, side: c.side === "old" ? "old" : "new", body });
  }
  const summary = s(o.summary).trim();
  if (!summary && comments.length === 0) return null;
  return { summary, comments };
}

export interface AnchoredComment {
  comment: ReviewComment;
  file: DiffFile;
  line: DiffLine;
  /** The path to post on: the new path (the old one for a deleted file). */
  path: string;
}

function normalizeCommentPath(path: string): string {
  return path.trim().replace(/^\.\//, "").replace(/^[ab]\//, "").replace(/^\/+/, "");
}

/** The diff file a comment's path names: exact, else the one it ends with (the agent may prefix the repo folder). */
function findFile(files: DiffFile[], rawPath: string): DiffFile | null {
  const path = normalizeCommentPath(rawPath);
  const exact = files.find((f) => f.newPath === path || f.oldPath === path);
  if (exact) return exact;
  const suffix = files.filter((f) => [f.newPath, f.oldPath].some((p) => p && path.endsWith(`/${p}`)));
  return suffix.length === 1 ? suffix[0] : null;
}

/**
 * Split the agent's comments into those that land on a line of the PR's diff (posted
 * inline) and the rest (folded into the summary, since every host rejects inline comments
 * on lines outside the diff).
 */
export function anchorComments(files: DiffFile[], comments: ReviewComment[], max = MAX_INLINE_COMMENTS): { inline: AnchoredComment[]; unanchored: ReviewComment[] } {
  const inline: AnchoredComment[] = [];
  const unanchored: ReviewComment[] = [];
  for (const comment of comments) {
    const file = findFile(files, comment.path);
    const line = file ? (comment.side === "old" ? file.removedLines.get(comment.line) : file.newLines.get(comment.line)) : undefined;
    if (file && line && inline.length < max) {
      inline.push({ comment, file, line, path: (file.newPath ?? file.oldPath) as string });
    } else {
      unanchored.push(comment);
    }
  }
  return { inline, unanchored };
}

export function shortSha(sha: string | null | undefined): string {
  return (sha ?? "").slice(0, 7);
}

/**
 * The summary comment: the agent's summary, then any line comments that couldn't be placed
 * inline, then a footer naming the commit(s) reviewed.
 */
export function buildSummaryBody(opts: {
  summary: string;
  unanchored: ReviewComment[];
  inlineCount: number;
  headSha: string;
  previousSha?: string | null;
}): string {
  const parts: string[] = [opts.summary.trim() || "_Review finished._"];
  if (opts.unanchored.length) {
    parts.push(
      `### Other notes\n\n${opts.unanchored
        .map((c) => `- **\`${normalizeCommentPath(c.path)}\`${c.line ? ` line ${c.line}` : ""}**: ${c.body.replace(/\n+/g, " ")}`)
        .join("\n")}`,
    );
  }
  const scope = opts.previousSha
    ? `changes since \`${shortSha(opts.previousSha)}\` up to \`${shortSha(opts.headSha)}\``
    : `\`${shortSha(opts.headSha)}\``;
  const inline = opts.inlineCount ? ` · ${opts.inlineCount} inline comment${opts.inlineCount === 1 ? "" : "s"}` : "";
  parts.push(`<sub>Automated review of ${scope}${inline} · AI Task Manager</sub>`);
  return parts.join("\n\n");
}

// ---- Which API a watched repository is reached through ---------------------------------

function originOf(repoUrl: string): string | null {
  const scp = repoUrl.match(/^[\w.-]+@([^:/\s]+):/);
  if (scp && !repoUrl.includes("://")) return `https://${scp[1]}`;
  try {
    return `https://${new URL(repoUrl).hostname}`;
  } catch {
    return null;
  }
}

function hostKind(repoUrl: string): PrHostProvider | "other" {
  const url = repoUrl.toLowerCase();
  if (url.includes("github.com")) return "github";
  if (url.includes("gitlab.")) return "gitlab";
  if (url.includes("bitbucket.")) return "bitbucket";
  return "other";
}

/**
 * The API host for a repository watched by an integration, or an error when the URL
 * plainly belongs to another host (a gitlab.com URL in the GitHub integration). Self-hosted
 * GitLab is reached at the configured base URL, else at https://<repo host>; Bitbucket Data
 * Center's API base is derived from the repo URL unless one is configured.
 */
export function hostForRepo(
  provider: PrHostProvider,
  repoUrl: string,
  baseUrl: string,
): { ok: true; host: { provider: PrHostProvider; baseUrl: string } } | { ok: false; error: string } {
  const kind = hostKind(repoUrl);
  const label = GIT_HOST_INTEGRATIONS.find((i) => i.provider === provider)?.name ?? provider;
  if (kind !== "other" && kind !== provider) return { ok: false, error: `${repoUrl} isn't a ${label} repository` };
  if (provider === "github" && kind !== "github") return { ok: false, error: `${repoUrl} isn't a github.com repository` };
  if (provider === "gitlab") return { ok: true, host: { provider, baseUrl: baseUrl || originOf(repoUrl) || "https://gitlab.com" } };
  return { ok: true, host: { provider, baseUrl } };
}

/** The repo folder name a task clones it into. */
export function repoAliasFromUrl(url: string): string {
  return url.replace(/\/+$/, "").split(/[/:]/).pop()?.replace(/\.git$/, "") || "repo";
}
