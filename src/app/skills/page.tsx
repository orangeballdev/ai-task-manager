"use client";
// Skills Library: reusable agent skills, written here by hand or synced from watched Git
// repositories (read-only). Data comes from /api/skills and /api/skill-repos — see
// src/lib/skills.ts for the rules.
// Every task run gets the whole library (src/lib/skills-runtime.ts).
import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { toast } from "sonner";
import {
  AlertTriangle,
  BookOpen,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  GitBranch,
  Lock,
  Paperclip,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { Card } from "@/components/ui/card";
import { CardGrid } from "@/components/ui/card-grid";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { confirm } from "@/components/ui/confirm-dialog";
import { MarkdownContent } from "@/components/MarkdownContent";
import { SkillAttachmentsField, SkillFileList, type PendingSkillFile } from "@/components/SkillAttachments";
import { uploadInChunks } from "@/lib/chunked-upload-client";
import { fetchJson } from "@/lib/fetch-json";
import { skillAttachmentUrl } from "@/lib/skill-files";
import { DEFAULT_SYNC_INTERVAL_MINUTES, skillWebLinks, type PublicSkill } from "@/lib/skills";

interface SkillRepo {
  id: string;
  url: string;
  branch: string;
  subdirectory: string;
  intervalMinutes: number;
  enabled: boolean;
  lastSyncedAt: string | null;
  lastSyncStatus: string;
  lastSyncError: string | null;
  lastCommitSha: string | null;
  skillCount: number;
}

type SourceFilter = "all" | "manual" | "git";
const SOURCE_LABELS: Record<SourceFilter, string> = { all: "All sources", manual: "Manual", git: "Git repositories" };

async function sendJson(url: string, method: string, body?: unknown): Promise<{ ok: boolean; data: Record<string, unknown> }> {
  const res = await fetch(url, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { ok: res.ok, data };
}

function shortSha(sha: string | null | undefined) {
  return sha ? sha.slice(0, 7) : null;
}

function formatWhen(iso: string | null) {
  return iso ? new Date(iso).toLocaleString() : "never";
}

// ---------------------------------------------------------------------------
// Dialogs
// ---------------------------------------------------------------------------

/** Create/edit a manual skill. Remounted (via `key`) each time it opens. */
function SkillDialog({
  open,
  onOpenChange,
  skill,
  onSubmit,
  onFilesChanged,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  skill: PublicSkill | null;
  /** Saves the text (creating the skill when `id` is null) and returns the skill's id, or null when it failed. */
  onSubmit: (id: string | null, data: { name: string; description: string; content: string }) => Promise<string | null>;
  onFilesChanged: () => Promise<void>;
}) {
  const [name, setName] = useState(skill?.name ?? "");
  const [description, setDescription] = useState(skill?.description ?? "");
  const [content, setContent] = useState(skill?.content ?? "");
  // Attachments are applied on Save, after the text: a new skill has no id to attach to before.
  const [savedId, setSavedId] = useState(skill?.id ?? null);
  const [files, setFiles] = useState(skill?.files ?? []);
  const [removed, setRemoved] = useState<string[]>([]);
  const [pending, setPending] = useState<PendingSkillFile[]>([]);
  const [progress, setProgress] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  /** Removes and uploads what was picked. Whatever fails stays listed, so Save can be pressed again. */
  async function applyFiles(id: string) {
    let failed = false;
    for (const fileId of removed) {
      const r = await sendJson(`/api/skills/${id}/files/${fileId}`, "DELETE");
      if (r.ok) setRemoved((prev) => prev.filter((x) => x !== fileId));
      else {
        failed = true;
        toast.error(`Couldn't remove an attached file: ${String(r.data.error ?? "unknown error")}`);
      }
    }
    for (const p of pending) {
      try {
        const upload = await uploadInChunks(p.file, p.file.name, (sent, total) =>
          setProgress(`Uploading ${p.path} (${total ? Math.round((sent / total) * 100) : 100}%)`),
        );
        const r = await sendJson(`/api/skills/${id}/files`, "POST", { uploadId: upload.id, path: p.path });
        if (!r.ok) throw new Error(String(r.data.error ?? "unknown error"));
        const added = r.data as unknown as PublicSkill["files"][number];
        setFiles((prev) => [...prev.filter((f) => f.id !== added.id), added]);
        setPending((prev) => prev.filter((x) => x !== p));
      } catch (err) {
        failed = true;
        toast.error(`Couldn't attach ${p.path}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    setProgress(null);
    if (removed.length || pending.length) await onFilesChanged().catch(() => {});
    return !failed;
  }

  async function handleSubmit() {
    if (!name.trim()) {
      toast.error("Name is required");
      return;
    }
    setSaving(true);
    try {
      const id = await onSubmit(savedId, { name: name.trim(), description: description.trim(), content });
      if (!id) return;
      setSavedId(id);
      if (await applyFiles(id)) onOpenChange(false);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{skill ? "Edit skill" : "New skill"}</DialogTitle>
          <DialogDescription>Reusable instructions for agents. Names are unique across the library.</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-4 mt-2">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="skill-name">Name</Label>
            <Input id="skill-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. pdf-forms" autoFocus />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="skill-description">Description</Label>
            <Textarea
              id="skill-description"
              rows={2}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="What it does and when an agent should use it"
              className="text-sm"
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="skill-content">Instructions</Label>
            <Textarea
              id="skill-content"
              rows={12}
              value={content}
              onChange={(e) => setContent(e.target.value)}
              placeholder="Markdown instructions the agent follows"
              className="text-sm font-mono max-h-[50vh]"
            />
          </div>
          <SkillAttachmentsField
            skillId={savedId}
            files={files}
            pending={pending}
            disabled={saving}
            onAdd={(added) => setPending((prev) => [...prev.filter((p) => !added.some((a) => a.path === p.path)), ...added])}
            onRemovePending={(p) => setPending((prev) => prev.filter((x) => x !== p))}
            onRemoveFile={(f) => {
              setFiles((prev) => prev.filter((x) => x.id !== f.id));
              setRemoved((prev) => [...prev, f.id]);
            }}
          />
        </div>
        <DialogFooter className="mt-4">
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={saving}>Cancel</Button>
          <Button onClick={handleSubmit} disabled={saving}>{progress ?? (saving ? "Saving..." : savedId ? "Save" : "Create skill")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Add/edit a watched repository. Remounted (via `key`) each time it opens. */
function RepoDialog({
  open,
  onOpenChange,
  repo,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  repo: SkillRepo | null;
  onSubmit: (data: { url: string; branch: string; subdirectory: string; intervalMinutes: number }) => Promise<boolean>;
}) {
  const [url, setUrl] = useState(repo?.url ?? "");
  const [branch, setBranch] = useState(repo?.branch ?? "main");
  const [subdirectory, setSubdirectory] = useState(repo?.subdirectory ?? "skills");
  const [intervalMinutes, setIntervalMinutes] = useState(String(repo?.intervalMinutes ?? DEFAULT_SYNC_INTERVAL_MINUTES));
  const [saving, setSaving] = useState(false);

  async function handleSubmit() {
    if (!url.trim()) {
      toast.error("Repository URL is required");
      return;
    }
    setSaving(true);
    try {
      const ok = await onSubmit({ url: url.trim(), branch: branch.trim(), subdirectory: subdirectory.trim(), intervalMinutes: Number(intervalMinutes) });
      if (ok) onOpenChange(false);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{repo ? "Edit repository" : "Watch a repository"}</DialogTitle>
          <DialogDescription>
            Every <code>SKILL.md</code> under the subdirectory becomes a read-only skill (YAML frontmatter
            <code> name</code> and <code>description</code>, body as instructions), with the other files in its folder
            attached. Sync only ever pulls; private
            repositories use the Git token or SSH key from Settings → Git.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-4 mt-2">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="repo-url">Repository URL</Label>
            <Input id="repo-url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://github.com/acme/agent-skills.git" autoFocus />
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="repo-branch">Branch</Label>
              <Input id="repo-branch" value={branch} onChange={(e) => setBranch(e.target.value)} placeholder="main" />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="repo-subdir">Skills directory</Label>
              <Input id="repo-subdir" value={subdirectory} onChange={(e) => setSubdirectory(e.target.value)} placeholder="skills (blank = root)" />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="repo-interval">Sync every (min)</Label>
              <Input id="repo-interval" type="number" min={1} max={1440} value={intervalMinutes} onChange={(e) => setIntervalMinutes(e.target.value)} />
            </div>
          </div>
        </div>
        <DialogFooter className="mt-4">
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={saving}>Cancel</Button>
          <Button onClick={handleSubmit} disabled={saving}>{saving ? "Saving..." : repo ? "Save" : "Watch repository"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Repositories
// ---------------------------------------------------------------------------

function SyncStatusBadge({ repo, syncing }: { repo: SkillRepo; syncing: boolean }) {
  const status = syncing ? "syncing" : repo.lastSyncStatus;
  if (status === "syncing") return <Badge variant="secondary"><RefreshCw className="animate-spin" />Syncing</Badge>;
  if (status === "success") return <Badge variant="outline" className="text-green-400 border-green-500/40">Synced</Badge>;
  if (status === "warning") return <Badge variant="outline" className="text-amber-400 border-amber-500/40">Synced with warnings</Badge>;
  if (status === "error") return <Badge variant="destructive">Sync failed</Badge>;
  return <Badge variant="secondary">Not synced yet</Badge>;
}

function RepoRow({
  repo,
  syncing,
  onSync,
  onEdit,
  onToggle,
  onDelete,
}: {
  repo: SkillRepo;
  syncing: boolean;
  onSync: () => void;
  onEdit: () => void;
  onToggle: (enabled: boolean) => void;
  onDelete: () => void;
}) {
  const links = skillWebLinks(repo.url, null, repo.lastCommitSha);
  return (
    <div className="flex flex-col gap-2 py-3 border-b border-border last:border-b-0">
      <div className="flex flex-wrap items-center gap-2">
        <GitBranch className="size-4 text-muted-foreground shrink-0" />
        <span className="font-mono text-sm break-all">{repo.url}</span>
        <SyncStatusBadge repo={repo} syncing={syncing} />
        <div className="ml-auto flex items-center gap-1">
          <Switch checked={repo.enabled} onCheckedChange={onToggle} aria-label="Automatic sync" />
          <Button size="sm" variant="outline" onClick={onSync} disabled={syncing}>
            <RefreshCw className={`size-3.5 mr-1 ${syncing ? "animate-spin" : ""}`} />
            Sync now
          </Button>
          <Button size="icon-sm" variant="ghost" onClick={onEdit} aria-label="Edit repository"><Pencil className="size-3.5" /></Button>
          <Button size="icon-sm" variant="ghost" onClick={onDelete} aria-label="Stop watching"><Trash2 className="size-3.5" /></Button>
        </div>
      </div>
      <div className="text-xs text-muted-foreground flex flex-wrap gap-x-4 gap-y-1 pl-6">
        <span>Branch <code>{repo.branch}</code></span>
        <span>Directory <code>{repo.subdirectory || "/"}</code></span>
        <span>{repo.enabled ? `Every ${repo.intervalMinutes} min` : "Automatic sync off"}</span>
        <span>Last sync: {formatWhen(repo.lastSyncedAt)}</span>
        {repo.lastCommitSha && (
          <span>
            Commit{" "}
            {links.commit ? (
              <a href={links.commit} target="_blank" rel="noreferrer" className="font-mono underline underline-offset-2">{shortSha(repo.lastCommitSha)}</a>
            ) : (
              <code>{shortSha(repo.lastCommitSha)}</code>
            )}
          </span>
        )}
        <span>{repo.skillCount} skill{repo.skillCount === 1 ? "" : "s"}</span>
      </div>
      {repo.lastSyncError && (repo.lastSyncStatus === "error" || repo.lastSyncStatus === "warning") && (
        <div
          className={`ml-6 text-xs rounded-md border px-3 py-2 whitespace-pre-wrap font-mono flex gap-2 ${
            repo.lastSyncStatus === "error" ? "border-red-500/40 bg-red-500/10 text-red-300" : "border-amber-500/40 bg-amber-500/10 text-amber-200"
          }`}
        >
          <AlertTriangle className="size-3.5 shrink-0 mt-0.5" />
          <span className="break-all">{repo.lastSyncError}</span>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Skills
// ---------------------------------------------------------------------------

function SkillCard({ skill, onEdit, onDelete }: { skill: PublicSkill; onEdit: () => void; onDelete: () => void }) {
  const [expanded, setExpanded] = useState(false);
  const links = skillWebLinks(skill.repoUrl, skill.repoPath, skill.commitSha);
  return (
    <Card className="px-4 py-3 gap-2">
      <div className="flex items-start gap-2">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex items-start gap-2 text-left flex-1 min-w-0"
          aria-expanded={expanded}
        >
          {expanded ? <ChevronDown className="size-4 mt-0.5 shrink-0" /> : <ChevronRight className="size-4 mt-0.5 shrink-0" />}
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium break-all">{skill.name}</span>
              {skill.source === "git" ? (
                <Badge variant="outline"><GitBranch />Git</Badge>
              ) : (
                <Badge variant="secondary">Manual</Badge>
              )}
              {skill.readOnly && (
                <Badge variant="ghost" className="text-muted-foreground" title="Synced from Git: edit the file in the repository">
                  <Lock />Read-only
                </Badge>
              )}
              {skill.builtIn && (
                <Badge variant="outline" title="Built-in: can't be deleted; changes are versioned">
                  <Lock />Built-in
                </Badge>
              )}
              {skill.files.length > 0 && (
                <Badge variant="ghost" className="text-muted-foreground" title="Attached files">
                  <Paperclip />{skill.files.length} file{skill.files.length === 1 ? "" : "s"}
                </Badge>
              )}
            </div>
            {skill.description && <p className="text-sm text-muted-foreground mt-0.5 break-words">{skill.description}</p>}
          </div>
        </button>
        {skill.builtIn ? (
          <Link href="/skills/voice" className={buttonVariants({ size: "sm", variant: "outline", className: "shrink-0" })}>
            <Pencil className="size-3.5 mr-1" />Open
          </Link>
        ) : !skill.readOnly && (
          <div className="flex items-center gap-1 shrink-0">
            <Button size="icon-sm" variant="ghost" onClick={onEdit} aria-label={`Edit ${skill.name}`}><Pencil className="size-3.5" /></Button>
            <Button size="icon-sm" variant="ghost" onClick={onDelete} aria-label={`Delete ${skill.name}`}><Trash2 className="size-3.5" /></Button>
          </div>
        )}
      </div>
      {skill.source === "git" && (
        <div className="text-xs text-muted-foreground pl-6 flex flex-wrap gap-x-4 gap-y-1">
          <span className="break-all">
            {links.file ? (
              <a href={links.file} target="_blank" rel="noreferrer" className="underline underline-offset-2 inline-flex items-center gap-1">
                {skill.repoUrl} · {skill.repoPath}
                <ExternalLink className="size-3" />
              </a>
            ) : (
              <>{skill.repoUrl} · {skill.repoPath}</>
            )}
          </span>
          {skill.commitSha && (
            <span>
              Commit{" "}
              {links.commit ? (
                <a href={links.commit} target="_blank" rel="noreferrer" className="font-mono underline underline-offset-2">{shortSha(skill.commitSha)}</a>
              ) : (
                <code>{shortSha(skill.commitSha)}</code>
              )}
            </span>
          )}
        </div>
      )}
      {expanded && (
        <div className="min-w-0 overflow-x-auto pl-6 border-t border-border pt-3 mt-1 text-sm">
          {skill.content.trim() ? <MarkdownContent content={skill.content} resolveUrl={(url) => skillAttachmentUrl(skill, url)} /> : <p className="text-muted-foreground">No instructions yet.</p>}
          {skill.files.length > 0 && (
            <div className="mt-3">
              <SkillFileList skillId={skill.id} files={skill.files} />
            </div>
          )}
          <p className="text-xs text-muted-foreground mt-3">Updated {formatWhen(skill.updatedAt)}</p>
        </div>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export default function SkillsPage() {
  const [skills, setSkills] = useState<PublicSkill[]>([]);
  const [repos, setRepos] = useState<SkillRepo[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [source, setSource] = useState<SourceFilter>("all");
  const [syncingIds, setSyncingIds] = useState<Set<string>>(new Set());

  const [skillDialog, setSkillDialog] = useState<{ open: boolean; skill: PublicSkill | null; key: number }>({ open: false, skill: null, key: 0 });
  const [repoDialog, setRepoDialog] = useState<{ open: boolean; repo: SkillRepo | null; key: number }>({ open: false, repo: null, key: 0 });

  const loadSkills = useCallback(async () => {
    const data = await fetchJson<{ skills: PublicSkill[] }>("/api/skills");
    setSkills(data.skills);
  }, []);
  const loadRepos = useCallback(async () => {
    const data = await fetchJson<{ repos: SkillRepo[] }>("/api/skill-repos");
    setRepos(data.repos);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const refresh = () =>
      Promise.all([
        fetchJson<{ skills: PublicSkill[] }>("/api/skills"),
        fetchJson<{ repos: SkillRepo[] }>("/api/skill-repos"),
      ]).then(([s, r]) => {
        if (cancelled) return;
        setSkills(s.skills);
        setRepos(r.repos);
      });
    refresh()
      .catch(() => { if (!cancelled) toast.error("Failed to load skills"); })
      .finally(() => { if (!cancelled) setLoading(false); });
    // The worker syncs watched repos in the background: refresh now and then so new
    // commits and sync errors show up without a reload.
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh().catch(() => {});
    }, 30_000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, []);

  const visibleSkills = useMemo(() => {
    const q = query.trim().toLowerCase();
    return skills
      .slice()
      .sort((a, b) => Number(!!b.builtIn) - Number(!!a.builtIn))
      .filter((s) => source === "all" || s.source === source)
      .filter((s) => !q || [s.name, s.description, s.content].some((v) => v.toLowerCase().includes(q)));
  }, [skills, query, source]);

  async function handleSaveSkill(id: string | null, data: { name: string; description: string; content: string }): Promise<string | null> {
    const r = id
      ? await sendJson(`/api/skills/${id}`, "PATCH", data)
      : await sendJson("/api/skills", "POST", data);
    if (!r.ok) {
      toast.error(String(r.data.error ?? "Failed to save skill"));
      return null;
    }
    toast.success(id ? "Skill saved" : "Skill created");
    await loadSkills();
    return String(r.data.id);
  }

  async function handleDeleteSkill(skill: PublicSkill) {
    const ok = await confirm({
      title: "Delete skill",
      description: `Delete "${skill.name}"${skill.files.length ? " and its attached files" : ""}? This cannot be undone.`,
      confirmLabel: "Delete",
      variant: "destructive",
    });
    if (!ok) return;
    const r = await sendJson(`/api/skills/${skill.id}`, "DELETE");
    if (!r.ok) {
      toast.error(String(r.data.error ?? "Failed to delete skill"));
      return;
    }
    setSkills((prev) => prev.filter((s) => s.id !== skill.id));
    toast.success("Skill deleted");
  }

  async function handleSync(repo: SkillRepo) {
    setSyncingIds((prev) => new Set(prev).add(repo.id));
    try {
      const r = await sendJson(`/api/skill-repos/${repo.id}/sync`, "POST");
      const message = String(r.data.message ?? "");
      if (r.ok) {
        if (r.data.status === "warning") toast.warning(`Synced with warnings: ${message.split("\n")[0]}`);
        else toast.success(`Synced: ${message}`);
      } else toast.error(`Sync failed: ${message || "unknown error"}`);
    } finally {
      setSyncingIds((prev) => { const next = new Set(prev); next.delete(repo.id); return next; });
      await Promise.all([loadSkills(), loadRepos()]).catch(() => {});
    }
  }

  async function handleSaveRepo(data: { url: string; branch: string; subdirectory: string; intervalMinutes: number }): Promise<boolean> {
    const editing = repoDialog.repo;
    const r = editing
      ? await sendJson(`/api/skill-repos/${editing.id}`, "PATCH", data)
      : await sendJson("/api/skill-repos", "POST", data);
    if (!r.ok) {
      toast.error(String(r.data.error ?? "Failed to save repository"));
      return false;
    }
    await loadRepos();
    if (!editing) {
      toast.success("Repository added — syncing now");
      void handleSync(r.data as unknown as SkillRepo);
    } else toast.success("Repository saved");
    return true;
  }

  async function handleToggleRepo(repo: SkillRepo, enabled: boolean) {
    setRepos((prev) => prev.map((x) => (x.id === repo.id ? { ...x, enabled } : x)));
    const r = await sendJson(`/api/skill-repos/${repo.id}`, "PATCH", { enabled });
    if (!r.ok) {
      toast.error(String(r.data.error ?? "Failed to update repository"));
      await loadRepos();
    }
  }

  async function handleDeleteRepo(repo: SkillRepo) {
    const ok = await confirm({
      title: "Stop watching repository",
      description: `Stop watching ${repo.url}? Its ${repo.skillCount} synced skill${repo.skillCount === 1 ? "" : "s"} will be removed from the library. The repository itself is not touched.`,
      confirmLabel: "Stop watching",
      variant: "destructive",
    });
    if (!ok) return;
    const r = await sendJson(`/api/skill-repos/${repo.id}`, "DELETE");
    if (!r.ok) {
      toast.error(String(r.data.error ?? "Failed to remove repository"));
      return;
    }
    toast.success("Repository removed");
    await Promise.all([loadSkills(), loadRepos()]).catch(() => {});
  }

  return (
    <div className="w-full flex flex-col gap-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 flex-1 basis-72">
          <h1 className="text-2xl font-bold">Skills Library</h1>
          <p className="text-sm text-muted-foreground mt-0.5">
            Reusable instructions, written here or synced from a Git repository. Every task&apos;s agent gets them, and you
            can connect your other AI assistants (Claude Code, Claude Desktop, Cursor, …) through the{" "}
            <Link href="/docs/mcp" className="underline underline-offset-2">MCP server</Link> to use the same library, so all
            your skills are managed in one place. Your <Link href="/skills/voice" className="underline underline-offset-2">Voice</Link> is a
            built-in skill that tasks writing emails, posts and replies get automatically. Feedback you give repeatedly in reviews is offered as a new rule on the{" "}
            <Link href="/suggestions" className="underline underline-offset-2">Suggestions</Link> page.
          </p>
        </div>
        <Button size="sm" className="shrink-0" onClick={() => setSkillDialog((d) => ({ open: true, skill: null, key: d.key + 1 }))}>
          <Plus className="size-4 mr-1.5" />
          New Skill
        </Button>
      </div>

      <Card className="px-4 py-3 gap-1">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0 flex-1 basis-60">
            <h2 className="font-semibold">Watched repositories</h2>
            <p className="text-xs text-muted-foreground">
              Pulled on their interval and on &ldquo;Sync now&rdquo;. Skills from a repository are read-only here — edit the file and commit.
            </p>
          </div>
          <Button size="sm" variant="outline" className="shrink-0" onClick={() => setRepoDialog((d) => ({ open: true, repo: null, key: d.key + 1 }))}>
            <Plus className="size-4 mr-1.5" />
            Add repository
          </Button>
        </div>
        {repos.length === 0 ? (
          !loading && <p className="text-sm text-muted-foreground py-3">No repositories watched yet.</p>
        ) : (
          <div>
            {repos.map((repo) => (
              <RepoRow
                key={repo.id}
                repo={repo}
                syncing={syncingIds.has(repo.id)}
                onSync={() => void handleSync(repo)}
                onEdit={() => setRepoDialog((d) => ({ open: true, repo, key: d.key + 1 }))}
                onToggle={(enabled) => void handleToggleRepo(repo, enabled)}
                onDelete={() => void handleDeleteRepo(repo)}
              />
            ))}
          </div>
        )}
      </Card>

      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search skills by name, description or content"
            className="flex-1 min-w-48"
            aria-label="Search skills"
          />
          <Select value={source} onValueChange={(v) => { if (v) setSource(v as SourceFilter); }}>
            <SelectTrigger className="w-48 max-sm:w-full" aria-label="Filter by source">
              <SelectValue>{SOURCE_LABELS[source]}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              {(Object.keys(SOURCE_LABELS) as SourceFilter[]).map((s) => (
                <SelectItem key={s} value={s}>{SOURCE_LABELS[s]}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        {loading ? (
          <p className="text-sm text-muted-foreground">Loading...</p>
        ) : skills.length === 0 ? (
          <Card>
            <div className="py-8 text-center text-sm text-muted-foreground flex flex-col items-center gap-2">
              <BookOpen className="size-6" />
              No skills yet. Click <strong>New Skill</strong> to write one, or add a repository to sync them from Git.
            </div>
          </Card>
        ) : visibleSkills.length === 0 ? (
          <Card>
            <div className="py-8 text-center text-sm text-muted-foreground">No skills match your search.</div>
          </Card>
        ) : (
          <div className="flex flex-col gap-2">
            <p className="text-xs text-muted-foreground">{visibleSkills.length} of {skills.length} skill{skills.length === 1 ? "" : "s"}</p>
            <CardGrid align="start">
              {visibleSkills.map((skill) => (
                <SkillCard
                  key={skill.id}
                  skill={skill}
                  onEdit={() => setSkillDialog((d) => ({ open: true, skill, key: d.key + 1 }))}
                  onDelete={() => void handleDeleteSkill(skill)}
                />
              ))}
            </CardGrid>
          </div>
        )}
      </div>

      <SkillDialog
        key={`skill-${skillDialog.key}`}
        open={skillDialog.open}
        onOpenChange={(open) => setSkillDialog((d) => ({ ...d, open }))}
        skill={skillDialog.skill}
        onSubmit={handleSaveSkill}
        onFilesChanged={loadSkills}
      />
      <RepoDialog
        key={`repo-${repoDialog.key}`}
        open={repoDialog.open}
        onOpenChange={(open) => setRepoDialog((d) => ({ ...d, open }))}
        repo={repoDialog.repo}
        onSubmit={handleSaveRepo}
      />
    </div>
  );
}
