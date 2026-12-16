// Git host API calls for the scheduled pull request reviews (src/lib/pr-review-runtime.ts):
// list a repo's open PRs, fetch a PR's diff, and post a review as a summary comment plus
// inline line comments — GitHub review comments, GitLab discussions with a position,
// Bitbucket Cloud / Data Center inline comments. Response parsing is pure and unit-tested
// in pr-review-integrations.ts; this file is only the HTTP.
import { httpFetch } from "./http-fetch";
import {
  githubHeaders,
  parseRepoPath,
  type PrHost,
} from "./pr-creator";
import { bitbucketAuthHeader, bitbucketRequest, cloudApi, parseBitbucketRepo, serverApi } from "./bitbucket";
import {
  parseBitbucketCloudPullRequests,
  parseBitbucketServerDiff,
  parseBitbucketServerPullRequests,
  parseGitHubPulls,
  parseGitLabDiffs,
  parseGitLabMergeRequests,
  parseUnifiedDiff,
  type AnchoredComment,
  type DiffFile,
  type OpenPr,
} from "./pr-review-integrations";

const MAX_PAGES = 10;

async function check(res: Response, what: string): Promise<Response> {
  if (!res.ok) throw new Error(`${what} failed (${res.status}): ${(await res.text()).slice(0, 500)}`);
  return res;
}

function gitlabApi(host: PrHost, repoUrl: string): string {
  return `${host.baseUrl.replace(/\/$/, "")}/api/v4/projects/${encodeURIComponent(parseRepoPath(repoUrl))}`;
}

function gitlabHeaders(token: string, json = false): Record<string, string> {
  return { Authorization: `Bearer ${token}`, ...(json ? { "Content-Type": "application/json" } : {}) };
}

// ---- Open pull requests ----------------------------------------------------------------

export async function listOpenPullRequests(host: PrHost, opts: { repoUrl: string; token: string }): Promise<OpenPr[]> {
  const { repoUrl, token } = opts;
  if (host.provider === "github") {
    const repoPath = parseRepoPath(repoUrl);
    const out: OpenPr[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const res = await check(
        await httpFetch(`https://api.github.com/repos/${repoPath}/pulls?state=open&per_page=100&page=${page}`, { headers: githubHeaders(token) }),
        "GitHub pull request list",
      );
      const body = (await res.json()) as unknown[];
      out.push(...parseGitHubPulls(body));
      if (!Array.isArray(body) || body.length < 100) break;
    }
    return out;
  }
  if (host.provider === "gitlab") {
    const out: OpenPr[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const res = await check(
        await httpFetch(`${gitlabApi(host, repoUrl)}/merge_requests?state=opened&per_page=100&page=${page}`, { headers: gitlabHeaders(token) }),
        "GitLab merge request list",
      );
      const body = (await res.json()) as unknown[];
      out.push(...parseGitLabMergeRequests(body));
      if (!Array.isArray(body) || body.length < 100) break;
    }
    return out;
  }
  const ref = parseBitbucketRepo(repoUrl, host.baseUrl);
  const out: OpenPr[] = [];
  if (ref.kind === "cloud") {
    let url: string | undefined = `${cloudApi(ref)}/pullrequests?state=OPEN&pagelen=50`;
    for (let page = 0; url && page < MAX_PAGES; page++) {
      const body = (await bitbucketRequest(url, token, "pull request list")) as { next?: string };
      out.push(...parseBitbucketCloudPullRequests(body));
      url = body?.next;
    }
    return out;
  }
  let start = 0;
  for (let page = 0; page < MAX_PAGES; page++) {
    const body = (await bitbucketRequest(`${serverApi(ref)}/pull-requests?state=OPEN&limit=100&start=${start}`, token, "pull request list")) as {
      isLastPage?: boolean;
      nextPageStart?: number;
    };
    out.push(...parseBitbucketServerPullRequests(body));
    if (body?.isLastPage !== false || typeof body.nextPageStart !== "number") break;
    start = body.nextPageStart;
  }
  return out;
}

// ---- Diffs -----------------------------------------------------------------------------

export interface PrDiff {
  files: DiffFile[];
  /** GitLab positions need the MR version's three commits. */
  gitlabRefs?: { baseSha: string; startSha: string; headSha: string };
}

export async function fetchPullRequestDiff(host: PrHost, opts: { repoUrl: string; number: number; token: string }): Promise<PrDiff> {
  const { repoUrl, number, token } = opts;
  if (host.provider === "github") {
    const res = await check(
      await httpFetch(`https://api.github.com/repos/${parseRepoPath(repoUrl)}/pulls/${number}`, {
        headers: { ...githubHeaders(token), Accept: "application/vnd.github.diff" },
      }),
      "GitHub pull request diff",
    );
    return { files: parseUnifiedDiff(await res.text()) };
  }
  if (host.provider === "gitlab") {
    const api = `${gitlabApi(host, repoUrl)}/merge_requests/${number}`;
    const versions = (await (await check(await httpFetch(`${api}/versions`, { headers: gitlabHeaders(token) }), "GitLab merge request versions")).json()) as Array<{
      base_commit_sha: string;
      start_commit_sha: string;
      head_commit_sha: string;
    }>;
    const v = versions[0];
    const gitlabRefs = v ? { baseSha: v.base_commit_sha, startSha: v.start_commit_sha, headSha: v.head_commit_sha } : undefined;
    const files: DiffFile[] = [];
    const first = await httpFetch(`${api}/diffs?per_page=100&page=1`, { headers: gitlabHeaders(token) });
    if (first.status === 404) {
      // GitLab before 15.7 has no /diffs: the (deprecated) /changes endpoint has the same entries.
      const body = (await (await check(await httpFetch(`${api}/changes`, { headers: gitlabHeaders(token) }), "GitLab merge request changes")).json()) as { changes?: unknown[] };
      return { files: parseGitLabDiffs(body.changes ?? []), gitlabRefs };
    }
    let res = await check(first, "GitLab merge request diff");
    for (let page = 1; page <= MAX_PAGES; page++) {
      if (page > 1) res = await check(await httpFetch(`${api}/diffs?per_page=100&page=${page}`, { headers: gitlabHeaders(token) }), "GitLab merge request diff");
      const body = (await res.json()) as unknown[];
      files.push(...parseGitLabDiffs(body));
      if (!Array.isArray(body) || body.length < 100) break;
    }
    return { files, gitlabRefs };
  }
  const ref = parseBitbucketRepo(repoUrl, host.baseUrl);
  if (ref.kind === "cloud") {
    // Redirects to the repository's /diff endpoint on the same API host.
    const res = await check(
      await httpFetch(`${cloudApi(ref)}/pullrequests/${number}/diff`, { headers: { Authorization: bitbucketAuthHeader(token), Accept: "text/plain" } }),
      "Bitbucket pull request diff",
    );
    return { files: parseUnifiedDiff(await res.text()) };
  }
  const body = await bitbucketRequest(`${serverApi(ref)}/pull-requests/${number}/diff?contextLines=3&whitespace=show`, token, "pull request diff");
  return { files: parseBitbucketServerDiff(body) };
}

// ---- Posting the review ------------------------------------------------------------------

export interface PostedReview {
  /** Inline comments that were posted. */
  inlinePosted: number;
  /** Inline comments the host refused; the caller folds them into the summary. */
  inlineFailed: AnchoredComment[];
}

/**
 * Post the inline comments. GitHub's are posted together with the summary as one review
 * (so `summary` is used there); the other hosts get one comment / discussion each and the
 * caller posts the summary afterwards with postSummaryComment(). Returns what didn't land.
 */
export async function postInlineComments(
  host: PrHost,
  opts: { repoUrl: string; number: number; token: string; diff: PrDiff; comments: AnchoredComment[]; summary: string },
): Promise<PostedReview & { summaryPosted: boolean }> {
  const { repoUrl, number, token, comments } = opts;
  if (host.provider === "github") {
    const res = await httpFetch(`https://api.github.com/repos/${parseRepoPath(repoUrl)}/pulls/${number}/reviews`, {
      method: "POST",
      headers: { ...githubHeaders(token), "Content-Type": "application/json" },
      body: JSON.stringify({
        body: opts.summary,
        event: "COMMENT",
        comments: comments.map((c) => ({
          path: c.path,
          line: c.line.kind === "del" ? c.line.oldLine : c.line.newLine,
          side: c.line.kind === "del" ? "LEFT" : "RIGHT",
          body: c.comment.body,
        })),
      }),
    });
    if (res.ok) return { inlinePosted: comments.length, inlineFailed: [], summaryPosted: true };
    // No commit_id: the comments were anchored on the diff fetched just now, i.e. the
    // current head. A review is all-or-nothing on GitHub (422 when one line isn't in the diff, e.g. the
    // branch moved): the caller posts the summary with every comment folded into it.
    if (res.status === 422 || res.status === 404) return { inlinePosted: 0, inlineFailed: comments, summaryPosted: false };
    throw new Error(`GitHub review failed (${res.status}): ${(await res.text()).slice(0, 500)}`);
  }

  let inlinePosted = 0;
  const inlineFailed: AnchoredComment[] = [];
  for (const c of comments) {
    try {
      await postOneInline(host, { repoUrl, number, token, diff: opts.diff, comment: c });
      inlinePosted++;
    } catch {
      inlineFailed.push(c);
    }
  }
  return { inlinePosted, inlineFailed, summaryPosted: false };
}

async function postOneInline(host: PrHost, opts: { repoUrl: string; number: number; token: string; diff: PrDiff; comment: AnchoredComment }): Promise<void> {
  const { repoUrl, number, token, comment: c } = opts;
  const oldPath = c.file.oldPath ?? c.path;
  const newPath = c.file.newPath ?? c.path;
  if (host.provider === "gitlab") {
    const refs = opts.diff.gitlabRefs;
    if (!refs) throw new Error("no merge request version");
    const position: Record<string, unknown> = {
      position_type: "text",
      base_sha: refs.baseSha,
      start_sha: refs.startSha,
      head_sha: refs.headSha,
      old_path: oldPath,
      new_path: newPath,
    };
    if (c.line.kind !== "del") position.new_line = c.line.newLine;
    if (c.line.kind !== "add") position.old_line = c.line.oldLine;
    await check(
      await httpFetch(`${gitlabApi(host, repoUrl)}/merge_requests/${number}/discussions`, {
        method: "POST",
        headers: gitlabHeaders(token, true),
        body: JSON.stringify({ body: c.comment.body, position }),
      }),
      "GitLab inline comment",
    );
    return;
  }
  const ref = parseBitbucketRepo(repoUrl, host.baseUrl);
  if (ref.kind === "cloud") {
    const inline = c.line.kind === "del" ? { path: newPath, from: c.line.oldLine } : { path: newPath, to: c.line.newLine };
    await bitbucketRequest(`${cloudApi(ref)}/pullrequests/${number}/comments`, token, "inline comment", {
      method: "POST",
      body: { content: { raw: c.comment.body }, inline },
    });
    return;
  }
  const anchor =
    c.line.kind === "del"
      ? { path: newPath, srcPath: oldPath, line: c.line.oldLine, lineType: "REMOVED", fileType: "FROM", diffType: "EFFECTIVE" }
      : { path: newPath, srcPath: oldPath, line: c.line.newLine, lineType: c.line.kind === "add" ? "ADDED" : "CONTEXT", fileType: "TO", diffType: "EFFECTIVE" };
  await bitbucketRequest(`${serverApi(ref)}/pull-requests/${number}/comments`, token, "inline comment", {
    method: "POST",
    body: { text: c.comment.body, anchor },
  });
}
