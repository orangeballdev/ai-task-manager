"use client";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { ChevronDown, ChevronRight, CircleDot, GitPullRequest, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import {
  DEFAULT_POLL_MINUTES,
  MAX_POLL_MINUTES,
  MIN_POLL_MINUTES,
  hostForRepo,
  parseRepoList,
  shortSha,
  type GitHostIntegrationId,
} from "@/lib/pr-review-integrations";
import type { PrHostProvider } from "@/lib/pr-creator";
import { DEFAULT_ISSUE_LABEL } from "@/lib/issue-tasks";

const MASK = "***";

interface GitHostIntegration {
  id: string;
  isEnabled: boolean;
  config: {
    token?: string;
    baseUrl?: string;
    repos?: string[];
    prReview?: boolean;
    pollMinutes?: number;
    skipDrafts?: boolean;
    instructions?: string;
    issueTasks?: boolean;
    issueLabel?: string;
    issueInstructions?: string;
    issuePickupComment?: boolean;
  };
  lastPolledAt: string | null;
  lastPollError: string | null;
}

interface TrackedPr {
  id: string;
  repoUrl: string;
  prNumber: number;
  prUrl: string;
  title: string;
  status: "open" | "merged" | "closed";
  headSha: string | null;
  lastReviewedSha: string | null;
  lastReviewedAt: string | null;
  reviewing: boolean;
  failedSha: string | null;
  lastTaskId: string | null;
}

const HOST_COPY: Record<GitHostIntegrationId, { tokenHelp: string; baseUrlLabel?: string; baseUrlHelp?: string; repoPlaceholder: string }> = {
  github: {
    tokenHelp: "A fine-grained token with Pull requests: read and write and Contents: read on the watched repositories (or a classic token with repo).",
    repoPlaceholder: "https://github.com/your-org/your-repo",
  },
  gitlab: {
    tokenHelp: "A personal, group or project access token with the api scope.",
    baseUrlLabel: "GitLab URL",
    baseUrlHelp: "For self-hosted GitLab, e.g. https://gitlab.example.com. Leave empty to use each repository's own host.",
    repoPlaceholder: "https://gitlab.com/your-group/your-project",
  },
  bitbucket: {
    tokenHelp: "Bitbucket Cloud: a repository or workspace access token, or email:API token. Data Center: an HTTP access token with repository write.",
    baseUrlLabel: "Data Center API base",
    baseUrlHelp: "Only for Bitbucket Data Center behind a different URL than its clone URLs. Leave empty otherwise.",
    repoPlaceholder: "https://bitbucket.org/your-workspace/your-repo",
  },
};

interface TrackedIssue {
  id: string;
  repoUrl: string;
  issueNumber: number;
  issueUrl: string;
  title: string;
  taskId: string | null;
  taskStatus: string | null;
  outcome: "pr" | "completed" | "no_changes" | "failed" | "cancelled" | null;
  prUrls: string[];
  reportedAt: string | null;
  lastError: string | null;
  /** Set for a labelled issue on a public repository still waiting for a maintainer's approval. */
  blockedReason: string | null;
}

function issueStatus(issue: TrackedIssue): { label: string; className: string } {
  if (issue.blockedReason) return { label: "Needs a maintainer", className: "bg-amber-500/15 text-amber-600 dark:text-amber-400" };
  if (!issue.taskId) return { label: "Task deleted", className: "bg-muted text-muted-foreground" };
  switch (issue.outcome) {
    case "pr": return { label: "PR opened", className: "bg-emerald-500/15 text-emerald-500" };
    case "completed": return { label: "Done", className: "bg-emerald-500/15 text-emerald-500" };
    case "no_changes": return { label: "No changes", className: "bg-muted text-muted-foreground" };
    case "failed": return { label: "Failed", className: "bg-red-500/15 text-red-500" };
    case "cancelled": return { label: "Cancelled", className: "bg-muted text-muted-foreground" };
  }
  if (issue.taskStatus === "running") return { label: "Working", className: "bg-sky-500/15 text-sky-500" };
  return { label: "Queued", className: "bg-amber-500/15 text-amber-600 dark:text-amber-400" };
}

function timeAgo(iso: string | null): string {
  if (!iso) return "never";
  const mins = Math.round((Date.now() - new Date(iso).getTime()) / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours} h ago`;
  return new Date(iso).toLocaleDateString();
}

function prStatus(pr: TrackedPr): { label: string; className: string } {
  if (pr.status === "merged") return { label: "Merged, no longer tracked", className: "bg-violet-500/15 text-violet-500" };
  if (pr.status === "closed") return { label: "Closed", className: "bg-muted text-muted-foreground" };
  if (pr.reviewing) return { label: "Reviewing", className: "bg-sky-500/15 text-sky-500" };
  if (pr.failedSha && pr.failedSha === pr.headSha) return { label: "Review failed", className: "bg-red-500/15 text-red-500" };
  if (pr.lastReviewedSha && pr.headSha && pr.headSha.startsWith(pr.lastReviewedSha.slice(0, 12))) {
    return { label: "Up to date", className: "bg-emerald-500/15 text-emerald-500" };
  }
  if (pr.lastReviewedSha) return { label: "New commits", className: "bg-amber-500/15 text-amber-600 dark:text-amber-400" };
  return { label: "Waiting", className: "bg-muted text-muted-foreground" };
}

export function GitHostIntegrationCard({ id, name, provider }: { id: GitHostIntegrationId; name: string; provider: PrHostProvider }) {
  const copy = HOST_COPY[id];
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [tokenConfigured, setTokenConfigured] = useState(false);
  const [tokenEditing, setTokenEditing] = useState(false);
  const [token, setToken] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [repos, setRepos] = useState("");
  const [prReview, setPrReview] = useState(true);
  const [pollMinutes, setPollMinutes] = useState(String(DEFAULT_POLL_MINUTES));
  const [skipDrafts, setSkipDrafts] = useState(true);
  const [instructions, setInstructions] = useState("");
  const supportsIssues = id === "github";
  const [issueTasks, setIssueTasks] = useState(false);
  const [issueLabel, setIssueLabel] = useState(DEFAULT_ISSUE_LABEL);
  const [issueInstructions, setIssueInstructions] = useState("");
  const [issuePickupComment, setIssuePickupComment] = useState(true);
  const [trackedIssues, setTrackedIssues] = useState<TrackedIssue[]>([]);
  const [lastPolledAt, setLastPolledAt] = useState<string | null>(null);
  const [lastPollError, setLastPollError] = useState<string | null>(null);
  const [knownRepos, setKnownRepos] = useState<string[]>([]);
  const [tracked, setTracked] = useState<TrackedPr[]>([]);
  const [checking, setChecking] = useState(false);

  const apply = useCallback((i: GitHostIntegration) => {
    setEnabled(i.isEnabled);
    setTokenConfigured(i.config.token === MASK);
    setBaseUrl(i.config.baseUrl ?? "");
    setRepos((i.config.repos ?? []).join("\n"));
    setPrReview(i.config.prReview !== false);
    setPollMinutes(String(i.config.pollMinutes ?? DEFAULT_POLL_MINUTES));
    setSkipDrafts(i.config.skipDrafts !== false);
    setInstructions(i.config.instructions ?? "");
    setIssueTasks(i.config.issueTasks === true);
    setIssueLabel(i.config.issueLabel || DEFAULT_ISSUE_LABEL);
    setIssueInstructions(i.config.issueInstructions ?? "");
    setIssuePickupComment(i.config.issuePickupComment !== false);
    setLastPolledAt(i.lastPolledAt);
    setLastPollError(i.lastPollError);
  }, []);

  const loadTracked = useCallback(async () => {
    try {
      const [prRes, issueRes] = await Promise.all([
        fetch(`/api/integrations/${id}/pull-requests`),
        supportsIssues ? fetch(`/api/integrations/${id}/issues`) : Promise.resolve(null),
      ]);
      if (prRes.ok) setTracked((await prRes.json()) as TrackedPr[]);
      if (issueRes?.ok) setTrackedIssues((await issueRes.json()) as TrackedIssue[]);
    } catch {
      // the lists are informational
    }
  }, [id, supportsIssues]);

  const load = useCallback(async () => {
    try {
      const [intRes, repoRes] = await Promise.all([fetch("/api/integrations"), fetch("/api/repos")]);
      const integrations = (await intRes.json()) as GitHostIntegration[];
      const mine = integrations.find((i) => i.id === id);
      if (mine) apply(mine);
      if (repoRes.ok) {
        const list = (await repoRes.json()) as Array<{ url: string }>;
        setKnownRepos(Array.from(new Set(list.map((r) => r.url))).filter((url) => hostForRepo(provider, url, "").ok));
      }
      await loadTracked();
    } catch {
      toast.error(`Failed to load the ${name} integration`);
    } finally {
      setLoading(false);
    }
  }, [apply, id, loadTracked, name, provider]);

  // eslint-disable-next-line react-hooks/set-state-in-effect -- load() is async; setState is in a Promise, not synchronously in the effect body
  useEffect(() => { void load(); }, [load]);

  async function handleSave() {
    setSaving(true);
    try {
      const config: Record<string, unknown> = {
        // "" clears a stored token (after Remove); the mask keeps it.
        token: tokenConfigured && !tokenEditing ? MASK : token.trim(),
        baseUrl: baseUrl.trim(),
        repos: parseRepoList(repos),
        prReview,
        pollMinutes: Number(pollMinutes) || DEFAULT_POLL_MINUTES,
        skipDrafts,
        instructions: instructions.trim(),
        ...(supportsIssues
          ? {
              issueTasks,
              issueLabel: issueLabel.trim() || DEFAULT_ISSUE_LABEL,
              issueInstructions: issueInstructions.trim(),
              issuePickupComment,
            }
          : {}),
      };
      const res = await fetch(`/api/integrations/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isEnabled: enabled, config }),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(err?.error ?? `Failed to save the ${name} integration`);
      }
      apply((await res.json()) as GitHostIntegration);
      setTokenEditing(false);
      setToken("");
      toast.success(
        `${name} integration saved`,
        enabled && (prReview || (supportsIssues && issueTasks))
          ? { description: `The repositories are checked within a minute.` }
          : undefined,
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : `Failed to save the ${name} integration`);
    } finally {
      setSaving(false);
    }
  }

  async function handleCheckNow() {
    setChecking(true);
    try {
      const res = await fetch(`/api/integrations/${id}/pull-requests`, { method: "POST" });
      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(err?.error ?? "Couldn't start a check");
      }
      toast.success(supportsIssues && issueTasks && !prReview ? "Checking for issues" : "Checking the repositories", { description: "The worker looks within about 30 seconds. Refresh the lists to see what it found." });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't start a check");
    } finally {
      setChecking(false);
    }
  }

  function addRepo(url: string) {
    const list = parseRepoList(repos);
    if (!list.includes(url)) setRepos([...list, url].join("\n"));
  }

  if (loading) return <div className="h-16 bg-muted rounded animate-pulse" />;

  const repoList = parseRepoList(repos);
  const suggestions = knownRepos.filter((url) => !repoList.includes(url)).slice(0, 8);
  const issuesOn = supportsIssues && issueTasks;
  const active = enabled && (prReview || issuesOn) && repoList.length > 0;

  return (
    <Card id={`${id}-integration`} className="scroll-mt-24">
      <CardHeader className="py-4">
        <button type="button" className="flex items-center gap-3 w-full text-left" onClick={() => setExpanded((v) => !v)}>
          <GitPullRequest className="size-4 shrink-0 text-muted-foreground" />
          <span className="text-sm font-medium flex-1">
            {name}
            <span className="ml-2 text-xs font-normal text-muted-foreground">{supportsIssues ? "PR review · Issues → tasks" : "PR review"}</span>
          </span>
          {enabled && lastPollError && (
            <span className="text-xs px-2 py-0.5 rounded-full font-medium bg-red-500/15 text-red-500">Needs attention</span>
          )}
          <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${enabled ? "bg-emerald-500/15 text-emerald-400" : "bg-muted text-muted-foreground"}`}>
            {enabled ? "Enabled" : "Disabled"}
          </span>
          <button
            type="button"
            role="switch"
            aria-checked={enabled}
            aria-label={`Enable ${name}`}
            onClick={(e) => { e.stopPropagation(); setEnabled((v) => !v); }}
            className={`shrink-0 relative inline-flex h-5 w-9 items-center rounded-full transition-colors focus:outline-none ${enabled ? "bg-primary" : "bg-muted-foreground/30"}`}
          >
            <span className={`inline-block h-4 w-4 rounded-full bg-white shadow transition-transform ${enabled ? "translate-x-4" : "translate-x-0.5"}`} />
          </button>
          {expanded ? <ChevronDown className="size-4 shrink-0 text-muted-foreground" /> : <ChevronRight className="size-4 shrink-0 text-muted-foreground" />}
        </button>
      </CardHeader>

      {expanded && (
        <CardContent className="flex flex-col gap-5 pt-0">
          <p className="text-sm text-muted-foreground">
            Connect {name} to the task manager. No webhooks to set up: the task manager checks the repositories below on a
            schedule and acts on what it finds. Changes are saved for the whole instance.
          </p>

          <div className="flex flex-col gap-4 border-t border-border pt-4">
            <p className="text-sm font-medium">Access</p>
            <div className="flex flex-col gap-2">
              <Label htmlFor={`${id}-token`}>Access token <span className="text-muted-foreground font-normal text-xs">(optional)</span></Label>
              {tokenConfigured && !tokenEditing ? (
                <div className="flex items-center justify-between rounded-md border border-border bg-muted/30 px-3 py-2">
                  <span className="text-sm text-muted-foreground font-mono tracking-widest">••••••••••••••••</span>
                  <div className="flex gap-1">
                    <Button variant="ghost" size="sm" onClick={() => { setTokenEditing(true); setToken(""); }}>Change</Button>
                    <Button variant="ghost" size="sm" onClick={() => { setTokenConfigured(false); setTokenEditing(false); setToken(""); }}>Remove</Button>
                  </div>
                </div>
              ) : (
                <div className="flex gap-2 items-end">
                  <Input id={`${id}-token`} type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder="Uses the token in Settings → Git when empty" autoFocus={tokenEditing} />
                  {tokenEditing && <Button variant="ghost" onClick={() => { setTokenEditing(false); setToken(""); }}>Cancel</Button>}
                </div>
              )}
              <p className="text-xs text-muted-foreground">
                {copy.tokenHelp} Used to read pull requests, clone them and post reviews; it&apos;s never shown to the agent.
                Without one, the token in <Link href="/settings/git" className="underline hover:text-foreground">Settings → Git</Link> is used.
              </p>
            </div>
            {copy.baseUrlLabel && (
              <div className="flex flex-col gap-2 max-w-md">
                <Label htmlFor={`${id}-base`}>{copy.baseUrlLabel} <span className="text-muted-foreground font-normal text-xs">(optional)</span></Label>
                <Input id={`${id}-base`} value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://…" />
                <p className="text-xs text-muted-foreground">{copy.baseUrlHelp}</p>
              </div>
            )}
          </div>

          <div className="flex flex-col gap-4 border-t border-border pt-4">
            <p className="text-sm font-medium">Repositories</p>
            <div className="flex flex-col gap-2">
              <Label htmlFor={`${id}-repos`}>Repositories to watch</Label>
              <Textarea id={`${id}-repos`} value={repos} onChange={(e) => setRepos(e.target.value)} placeholder={copy.repoPlaceholder} rows={3} className="font-mono text-xs" />
              <p className="text-xs text-muted-foreground">
                One repository URL per line (HTTPS or SSH).{supportsIssues ? " Pull request review and issues → tasks both use this list." : ""}
              </p>
              {suggestions.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {suggestions.map((url) => (
                    <button key={url} type="button" onClick={() => addRepo(url)} className="text-xs rounded-full border border-border px-2 py-0.5 touch:px-3 touch:py-2.5 text-left break-all text-muted-foreground hover:text-foreground hover:bg-muted font-mono">
                      + {url.replace(/^https?:\/\//, "").replace(/\.git$/, "")}
                    </button>
                  ))}
                </div>
              )}
            </div>
            <div className="flex flex-col gap-2 w-40">
              <Label htmlFor={`${id}-interval`}>Check every (minutes)</Label>
              <Input id={`${id}-interval`} type="number" min={MIN_POLL_MINUTES} max={MAX_POLL_MINUTES} value={pollMinutes} onChange={(e) => setPollMinutes(e.target.value)} />
            </div>
          </div>

          <div className="flex flex-col gap-4 border-t border-border pt-4">
            <div className="flex items-start justify-between gap-4">
              <div className="space-y-1">
                <p className="text-sm font-medium">Pull request review</p>
                <p className="text-xs text-muted-foreground">
                  Open pull requests with commits nobody has reviewed yet get a read-only review task. When it finishes, the
                  review is posted on the pull request: a summary comment plus inline comments on the lines they&apos;re about.
                  New commits get a review of just what changed, the same commit is never reviewed twice, and merged pull
                  requests are no longer tracked.
                </p>
              </div>
              <Switch checked={prReview} onCheckedChange={setPrReview} aria-label="Pull request review" />
            </div>

            {prReview && (
              <>
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={skipDrafts} onChange={(e) => setSkipDrafts(e.target.checked)} className="size-4" />
                  Skip draft pull requests
                </label>

                <div className="flex flex-col gap-2">
                  <Label htmlFor={`${id}-instructions`}>Review instructions <span className="text-muted-foreground font-normal text-xs">(optional)</span></Label>
                  <Textarea id={`${id}-instructions`} value={instructions} onChange={(e) => setInstructions(e.target.value)} placeholder="e.g. Focus on security and error handling. Don't comment on formatting." rows={2} />
                </div>
                <p className="text-xs text-muted-foreground">
                  Reviews run with your default AI provider, and each repository&apos;s defaults from the Repositories page (such as
                  priority) apply. Each review shows up as a task, so you can follow it and see its cost.
                </p>
              </>
            )}
          </div>

          {supportsIssues && (
            <div className="flex flex-col gap-4 border-t border-border pt-4">
              <div className="flex items-start justify-between gap-4">
                <div className="space-y-1">
                  <p className="text-sm font-medium">Issues → tasks</p>
                  <p className="text-xs text-muted-foreground">
                    Open issues with the label below become tasks on their repository. The agent does the work, its branch is
                    opened as a pull request that closes the issue, and the issue gets a comment linking the pull request with a
                    summary of the change (or saying why there isn&apos;t one). Each issue gets one task; retry the task to run it again.
                    In private repositories any labelled issue runs. In public ones (or when the visibility can&apos;t be read) the label
                    has to come from someone with write access, on text that wasn&apos;t edited after it was added.
                  </p>
                </div>
                <Switch checked={issueTasks} onCheckedChange={setIssueTasks} aria-label="Issues to tasks" />
              </div>

              {issueTasks && (
                <>
                  <div className="flex flex-col gap-2 max-w-xs">
                    <Label htmlFor={`${id}-issue-label`}>Label</Label>
                    <Input id={`${id}-issue-label`} value={issueLabel} onChange={(e) => setIssueLabel(e.target.value)} placeholder={DEFAULT_ISSUE_LABEL} />
                    <p className="text-xs text-muted-foreground">
                      Only issues carrying this label are picked up. People with triage access can add it, and so can issue
                      templates and GitHub Actions, so in a public repository the label only counts when the latest time it was
                      added came from someone with write, maintain or admin access, and the issue wasn&apos;t edited afterwards. Otherwise
                      the issue gets one comment saying why; remove and re-add the label to approve the current text.
                    </p>
                  </div>
                  <label className="flex items-center gap-2 text-sm">
                    <input type="checkbox" checked={issuePickupComment} onChange={(e) => setIssuePickupComment(e.target.checked)} className="size-4" />
                    Comment on the issue when its task is created
                  </label>
                  <div className="flex flex-col gap-2">
                    <Label htmlFor={`${id}-issue-instructions`}>Instructions for issue tasks <span className="text-muted-foreground font-normal text-xs">(optional)</span></Label>
                    <Textarea id={`${id}-issue-instructions`} value={issueInstructions} onChange={(e) => setIssueInstructions(e.target.value)} placeholder="e.g. Add or update tests for every fix. Keep changes small." rows={2} />
                  </div>
                  <p className="text-xs text-muted-foreground">
                    The access token needs Issues: read and write, Contents: read and write and Metadata: read (to check each
                    repository&apos;s visibility and who added the label) as well. Tasks use each
                    repository&apos;s defaults from the Repositories page (provider, priority, team) and are labelled{" "}
                    <code>github-issue</code>. Set the app&apos;s address in Settings → Admin to link the task from the issue comments.
                  </p>
                </>
              )}
            </div>
          )}

          {enabled && (
            <div className="flex flex-col gap-3 border-t border-border pt-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-sm font-medium">
                  {prReview || tracked.length > 0 ? "Tracked pull requests" : "Checks"}
                  <span className="ml-2 text-xs font-normal text-muted-foreground">Last checked {timeAgo(lastPolledAt)}</span>
                </p>
                <div className="flex gap-1">
                  <Button variant="ghost" size="sm" onClick={() => void loadTracked()}>
                    <RefreshCw className="size-3.5" /> Refresh
                  </Button>
                  <Button variant="outline" size="sm" onClick={() => void handleCheckNow()} disabled={checking || !active}>
                    Check now
                  </Button>
                </div>
              </div>
              {lastPollError && (
                <p className="text-xs text-red-500 whitespace-pre-wrap rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2">{lastPollError}</p>
              )}
              {tracked.length === 0 && !prReview ? null : tracked.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  {active ? "No pull requests reviewed yet. Open pull requests show up here after the next check." : "Add a repository and save to start reviewing pull requests."}
                </p>
              ) : (
                <ul className="flex flex-col divide-y divide-border rounded-md border border-border">
                  {tracked.map((pr) => {
                    const st = prStatus(pr);
                    return (
                      <li key={pr.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm">
                        <a href={pr.prUrl} target="_blank" rel="noreferrer" className="font-medium hover:underline min-w-0 flex-1 max-sm:basis-full truncate touch:whitespace-normal touch:break-words touch:py-1">
                          #{pr.prNumber} {pr.title}
                        </a>
                        <span className="text-xs text-muted-foreground font-mono truncate max-w-[16rem] touch:max-w-full">{pr.repoUrl.replace(/^https?:\/\//, "").replace(/\.git$/, "")}</span>
                        {pr.lastReviewedSha && (
                          <span className="text-xs text-muted-foreground">reviewed <code>{shortSha(pr.lastReviewedSha)}</code> {timeAgo(pr.lastReviewedAt)}</span>
                        )}
                        {pr.lastTaskId && (
                          <Link href={`/tasks/${pr.lastTaskId}`} className="text-xs underline touch:px-1.5 touch:py-2 text-muted-foreground hover:text-foreground">task</Link>
                        )}
                        <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${st.className}`}>{st.label}</span>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}

          {enabled && issuesOn && (
            <div className="flex flex-col gap-3 border-t border-border pt-4">
              <p className="text-sm font-medium">Issues turned into tasks</p>
              {trackedIssues.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  {active ? `No issues yet. Label an open issue “${issueLabel.trim() || DEFAULT_ISSUE_LABEL}” and it shows up here after the next check.` : "Add a repository and save to start turning issues into tasks."}
                </p>
              ) : (
                <ul className="flex flex-col divide-y divide-border rounded-md border border-border">
                  {trackedIssues.map((issue) => {
                    const st = issueStatus(issue);
                    return (
                      <li key={issue.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-sm">
                        <CircleDot className="size-3.5 shrink-0 text-muted-foreground" />
                        <a href={issue.issueUrl} target="_blank" rel="noreferrer" className="font-medium hover:underline min-w-0 flex-1 max-sm:basis-[calc(100%-2rem)] truncate touch:whitespace-normal touch:break-words touch:py-1">
                          #{issue.issueNumber} {issue.title}
                        </a>
                        <span className="text-xs text-muted-foreground font-mono truncate max-w-[16rem] touch:max-w-full">{issue.repoUrl.replace(/^https?:\/\//, "").replace(/\.git$/, "")}</span>
                        {issue.prUrls.map((url) => (
                          <a key={url} href={url} target="_blank" rel="noreferrer" className="text-xs underline touch:px-1.5 touch:py-2 text-muted-foreground hover:text-foreground">PR</a>
                        ))}
                        {issue.taskId && (
                          <Link href={`/tasks/${issue.taskId}`} className="text-xs underline touch:px-1.5 touch:py-2 text-muted-foreground hover:text-foreground">task</Link>
                        )}
                        {issue.blockedReason && <span className="text-xs text-muted-foreground truncate max-w-[20rem] touch:max-w-full touch:whitespace-normal touch:break-words" title={issue.blockedReason}>{issue.blockedReason}</span>}
                        {issue.lastError && <span className="text-xs text-red-500 truncate max-w-[20rem] touch:max-w-full touch:whitespace-normal touch:break-words" title={issue.lastError}>{issue.lastError}</span>}
                        <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${st.className}`}>{st.label}</span>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}

          <div className="flex justify-end pt-2">
            <Button onClick={handleSave} disabled={saving}>{saving ? "Saving…" : "Save"}</Button>
          </div>
        </CardContent>
      )}
    </Card>
  );
}
