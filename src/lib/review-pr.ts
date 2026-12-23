/**
 * Shared marker + prompt builder for the "Review PR" task action.
 *
 * The action re-runs the existing (completed) task on its existing branch,
 * asking the agent to review its own pull request, fix anything it finds,
 * and end with a message that reads as a standalone PR review comment. The
 * worker detects the marker in `task.context` after the run completes and
 * posts the agent's final message as a comment on the PR(s) this task is
 * attached to (see `src/worker/index.ts`).
 */
export const REVIEW_PR_MARKER = "## Review PR";

/** Heads the context section the "Make branch mergeable" action adds (rebase-only run). */
export const REBASE_MARKER = "## Make Branch Mergeable";

/** A maintenance pass over finished work (rebase only, or a PR review) rather than a run of the task itself. */
export function isMaintenanceRun(context: string | null | undefined): boolean {
  return Boolean(context && (context.includes(REBASE_MARKER) || context.includes(REVIEW_PR_MARKER)));
}

export function buildReviewPrContext(branchName: string): string {
  return `${REVIEW_PR_MARKER}
This is a review pass over your own prior work, continuing on the existing branch \`${branchName}\` and its open pull request.

1. Review the changes on this branch (e.g. \`git diff origin/main...HEAD\`, or the appropriate base branch, and \`git log\`) for correctness, code quality, missed edge cases, and test coverage.
2. If you find real issues, fix them directly — make the necessary code changes and commit them as you normally would.
3. End your final message with a concise, well-formatted PR review comment (Markdown) summarizing what you reviewed, any issues found, and any changes you made in response. Write it exactly as it should appear as a standalone PR comment — no extra preamble like "Here's my review". This final message will be posted automatically as a comment on the pull request.`;
}

/** What buildPrWebhookReviewContext() needs to know about the pull request. */
export interface PrReviewTarget {
  url: string;
  number: number;
  title: string;
  author: string;
  sourceBranch: string;
  targetBranch: string;
  /** Set for fork PRs: the command that checks out the PR's code in the clone. */
  forkFetch?: string | null;
  action: "opened" | "updated";
}

/**
 * Context for a review of someone else's pull request, queued by a "Pull request review"
 * webhook (src/app/api/webhooks/receive/[slug]/route.ts). The task is read-only (nothing
 * is committed or pushed); it carries REVIEW_PR_MARKER so the worker posts the agent's
 * final message as a comment on the PR.
 */
export function buildPrWebhookReviewContext(pr: PrReviewTarget): string {
  const checkout = pr.forkFetch
    ? `The pull request comes from a fork, so the workspace holds the target repository. Check out the PR's code first:\n\n\`\`\`\n${pr.forkFetch}\n\`\`\`\n\n`
    : `The repository is checked out on the PR's source branch \`${pr.sourceBranch}\`.\n\n`;
  return `${REVIEW_PR_MARKER}
Review pull request #${pr.number}${pr.title ? ` "${pr.title}"` : ""}${pr.author ? ` by ${pr.author}` : ""}: ${pr.url}
${pr.action === "updated" ? "\nNew commits were pushed to this pull request since it was opened. Review the pull request as it stands now.\n" : ""}
${checkout}1. Look at what the pull request changes against \`${pr.targetBranch}\`: \`git fetch origin ${pr.targetBranch}\` then \`git diff FETCH_HEAD...HEAD\` and \`git log FETCH_HEAD..HEAD\`.
2. Review it for correctness, bugs, security problems, missed edge cases, tests and readability. Read the surrounding code where you need to, and run the tests if that's quick.
3. Don't change, commit or push anything: this is a review only, and nothing you change is kept.
4. End your final message with the review, written in Markdown exactly as it should appear as a comment on the pull request: a one-line verdict, then the specific findings with file and line references, most important first. No preamble like "Here's my review". This final message is posted automatically as a comment on the pull request.`;
}

/** What buildPolledReviewContext() needs to know about the pull request. */
export interface PolledReviewTarget {
  url: string;
  number: number;
  title: string;
  author: string;
  sourceBranch: string;
  targetBranch: string;
  headSha: string;
  /** Set for fork PRs: the command that checks out the PR's code in the clone. */
  forkFetch?: string | null;
  /** The commit reviewed last time; null for a first review. */
  previousSha: string | null;
  /** The integration's extra review instructions. */
  instructions?: string;
  /** File the agent writes its summary and line comments to, at the workspace root. */
  outputFile: string;
}

/**
 * Context for a review queued by a Git host integration's scheduled poll (Settings →
 * Integrations → GitHub / GitLab / Bitbucket, src/lib/pr-review-runtime.ts). Read-only like
 * the webhook review; it carries REVIEW_PR_MARKER, and the agent also writes a JSON file
 * with line comments that the worker posts inline (see postPolledReview()).
 */
export function buildPolledReviewContext(pr: PolledReviewTarget): string {
  const checkout = pr.forkFetch
    ? `The pull request comes from a fork, so the workspace holds the target repository. Check out the PR's code first:\n\n\`\`\`\n${pr.forkFetch}\n\`\`\`\n\n`
    : `The repository is checked out on the PR's source branch \`${pr.sourceBranch}\`.\n\n`;
  const scope = pr.previousSha
    ? `This pull request was already reviewed at commit \`${pr.previousSha}\`. Review only what changed since then: \`git diff ${pr.previousSha}..HEAD\` (and \`git log ${pr.previousSha}..HEAD\`). Use the full diff against \`${pr.targetBranch}\` only for context. If that commit is no longer in the branch's history (the branch was force-pushed or rebased), review the whole pull request instead.`
    : `Review everything the pull request changes against \`${pr.targetBranch}\`.`;
  return `${REVIEW_PR_MARKER}
Review pull request #${pr.number}${pr.title ? ` "${pr.title}"` : ""}${pr.author ? ` by ${pr.author}` : ""}: ${pr.url} (head commit \`${pr.headSha}\`)

${checkout}The clone is shallow, so fetch history first: \`git fetch --unshallow origin\` (ignore the error if it's already complete), then \`git fetch origin ${pr.targetBranch}\`. The PR's changes are \`git diff FETCH_HEAD...HEAD\`.

1. ${scope}
2. Review it for correctness, bugs, security problems, missed edge cases, tests and readability. Read the surrounding code where you need to, and run the tests if that's quick.
3. Don't change, commit or push anything: this is a review only, and nothing you change is kept.${pr.instructions ? `\n4. The repository owner's review instructions:\n\n${pr.instructions}\n` : ""}

When you're done, write your review to \`${pr.outputFile}\` in the workspace root (the folder that contains the repository folder, not inside the repository) as JSON:

\`\`\`json
{
  "summary": "Markdown: a one-line verdict, then the overall findings, most important first.",
  "comments": [
    { "path": "src/example.ts", "line": 42, "body": "Markdown comment about this line." }
  ]
}
\`\`\`

- \`path\` is relative to the repository root; \`line\` is the line number in the new version of the file and must be a line the pull request adds or that is shown in its diff. For a comment on a removed line, add \`"side": "old"\` and use the old line number.
- Add a line comment only for a specific, actionable finding on that line; put general points in the summary. Leave \`comments\` empty when there's nothing line-specific.
- The summary is posted as a comment on the pull request and each line comment as an inline comment, automatically. Comments on lines outside the diff are added to the summary instead.

End your final message with the same summary, in Markdown, with no preamble like "Here's my review".`;
}
