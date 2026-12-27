"use client";
// The branch settings under "Only work in these repositories" on the agent create and edit
// screens: one block per repository entered, each unset field showing what it falls back to.
// The rules are in src/lib/agent-repo-form.ts.
import { useEffect, useId, useState } from "react";
import { RepoBranchInput } from "@/components/TaskFormContent";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { buildRepoCatalog, type CatalogRepo } from "@/lib/agent-repos";
import {
  EMPTY_REPO_SETTINGS,
  formRepos,
  previewSentence,
  repoSettingsView,
  type FormRepo,
  type RepoSettingsDraft,
  type RepoSettingsDrafts,
} from "@/lib/agent-repo-form";
import type { RepoItem } from "@/lib/repo-card";
import type { RepoGitMode } from "@/lib/task-branches";

export interface RepoOptions {
  /** Saved and recently used repositories, under the names the agent form accepts. */
  catalog: CatalogRepo[];
  saved: RepoItem[];
  /** Base branch from Settings → Git. */
  defaultBranch: string;
}

/** What the fields need to know about the user's repositories. Empty until loaded. */
export function useRepoOptions(): RepoOptions {
  const [options, setOptions] = useState<RepoOptions>({ catalog: [], saved: [], defaultBranch: "main" });
  useEffect(() => {
    let cancelled = false;
    const get = (url: string) => fetch(url).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    void Promise.all([get("/api/repos"), get("/api/settings")]).then(([repos, settings]: [RepoItem[] | null, Record<string, string> | null]) => {
      if (cancelled) return;
      const all = Array.isArray(repos) ? repos : [];
      const saved = all.filter((r) => r.saved);
      setOptions({
        catalog: buildRepoCatalog(saved, all.filter((r) => !r.saved)),
        saved,
        defaultBranch: settings?.git_default_base_branch || "main",
      });
    });
    return () => { cancelled = true; };
  }, []);
  return options;
}

const DEFAULT = "default";

function RepoFields({ repo, draft, options, onChange }: { repo: FormRepo; draft: RepoSettingsDraft; options: RepoOptions; onChange: (patch: Partial<RepoSettingsDraft>) => void }) {
  const id = useId();
  const { inherited, preview } = repoSettingsView(repo, draft, options.saved, options.defaultBranch);
  const source = (fromRepository: boolean) => (fromRepository ? "Repository default" : "Default");
  const labels: Record<RepoGitMode | typeof DEFAULT, string> = {
    [DEFAULT]: `${source(inherited.fromRepository.destination)}: ${inherited.destination.charAt(0).toLowerCase()}${inherited.destination.slice(1)}`,
    branch: "Push to a new branch",
    target: "Push to an existing branch",
    main: `Push directly to ${options.defaultBranch}`,
    pr: "Push to a new branch and open a pull request",
  };
  return (
    <div role="group" aria-labelledby={`${id}-name`} className="grid gap-3 rounded-md border border-border p-3">
      <p id={`${id}-name`} className="font-mono text-sm font-medium [overflow-wrap:anywhere]">{repo.name}</p>
      <div className="grid items-start gap-3 md:grid-cols-3">
        <div className="grid gap-1.5">
          <Label htmlFor={`${id}-base`} className="text-xs">Base branch</Label>
          <RepoBranchInput id={`${id}-base`} value={draft.baseBranch} onChange={(baseBranch) => onChange({ baseBranch })} repoUrl={repo.url} placeholder={inherited.baseBranch} />
          {!draft.baseBranch.trim() && <p className="text-xs text-muted-foreground">{source(inherited.fromRepository.baseBranch)}: {inherited.baseBranch}</p>}
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor={`${id}-after`} className="text-xs">After completion</Label>
          <Select value={draft.afterCompletion || DEFAULT} onValueChange={(v) => { if (v) onChange({ afterCompletion: v === DEFAULT ? "" : (v as RepoGitMode) }); }}>
            <SelectTrigger id={`${id}-after`}><SelectValue>{labels[draft.afterCompletion || DEFAULT]}</SelectValue></SelectTrigger>
            <SelectContent>
              {(Object.keys(labels) as (keyof typeof labels)[]).map((m) => <SelectItem key={m} value={m}>{labels[m]}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
        {draft.afterCompletion === "target" && (
          <div className="grid gap-1.5">
            <Label htmlFor={`${id}-target`} className="text-xs">Target branch (required)</Label>
            <RepoBranchInput id={`${id}-target`} value={draft.targetBranch} onChange={(targetBranch) => onChange({ targetBranch })} repoUrl={repo.url} placeholder="Branch to push to" />
          </div>
        )}
      </div>
      <p className="text-xs text-muted-foreground" aria-live="polite">{preview ? previewSentence(preview) : "Enter the branch its finished work is pushed to."}</p>
    </div>
  );
}

export function RepoBranchFields({ text, drafts, onChange, options }: { text: string; drafts: RepoSettingsDrafts; onChange: (drafts: RepoSettingsDrafts) => void; options: RepoOptions }) {
  const repos = formRepos(text, options.catalog);
  if (repos.length === 0) {
    return (
      <p className="text-xs text-muted-foreground">
        Its tasks use each repository&apos;s own branch defaults. To give the agent its own base branch or push destination, enter the repository above.
      </p>
    );
  }
  return (
    <div className="grid gap-2">
      <p className="text-xs text-muted-foreground">
        Branches this agent uses. Anything left at its default follows the repository, and a branch set on a task still wins. A branch you name must already exist. Changes apply to new tasks only.
      </p>
      {repos.map((repo) => (
        <RepoFields
          key={repo.key}
          repo={repo}
          draft={drafts[repo.key] ?? EMPTY_REPO_SETTINGS}
          options={options}
          onChange={(patch) => onChange({ ...drafts, [repo.key]: { ...(drafts[repo.key] ?? EMPTY_REPO_SETTINGS), ...patch } })}
        />
      ))}
    </div>
  );
}
