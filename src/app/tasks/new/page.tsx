"use client";
import { useState, useEffect, useRef, Suspense } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import { Button, buttonVariants } from "@/components/ui/button";
import { toast } from "sonner";
import { PromptBuilderModal } from "@/components/PromptBuilderModal";
import { TaskFormContent, deriveAlias, type Repo, type RepoTestState, type RepoHistory, type LinkedContextItem } from "@/components/TaskFormContent";
import type { AdvancedOptionField } from "@/components/AdvancedOptions";
import type { OutputType } from "@/components/OutputTypeSelector";
import { WorkloadPicker } from "@/components/WorkloadPicker";
import { DEFAULT_WORKLOAD, workloadPluginOrDefault } from "@/plugins/registry";
import type { WorkloadOptions } from "@/plugins/types";
import type { StorageInputSpec, StorageOutputSpec } from "@/lib/storage";
import { DEFAULT_PRIORITY, normalizePriority } from "@/lib/priority";
import { normalizeEffort, normalizeEffortChoice } from "@/lib/effort";
import { normalizeToolAccess, type ToolAccessMap } from "@/lib/agent-tools";
import { normalizeConnectorSelection } from "@/lib/connectors/registry";
import { getAnalytics } from "@/components/WebAnalytics";
import { ReviewTaskForm } from "@/components/ReviewTaskForm";

import type { TaskAttachment, TaskContextFile } from "@/lib/types";
import { lastTasksViewFromCookie, resolveTasksHome } from "@/lib/tasks-home";

/** The tasks view (list or board) the user last used — where to land when the form closes. */
function tasksHomeHref(homePage: string): string {
  return resolveTasksHome({ lastView: lastTasksViewFromCookie(typeof document === "undefined" ? "" : document.cookie), homePage });
}

const DRAFT_KEY = "new-task-draft";

interface DraftState {
  title: string;
  description: string;
  context: string;
  costBudget: string;
  labels: string[];
  tokenBudget: string;
  repos: Repo[];
  gitMode: "branch" | "target" | "main" | "pr";
  targetBranch: string;
  outputType: OutputType;
  workload?: string;
  workloadOptions?: WorkloadOptions;
  priority: string;
  effort: string | null;
  toolAccess?: ToolAccessMap;
  connectors?: string[];
  aiProviderId: string | null;
  useSmartProvider: boolean;
  taskModel: string | null;
  contextFiles: TaskContextFile[];
  isRecurring: boolean;
  cronExpression: string;
  addToBacklog: boolean;
  createValidationTask: boolean;
  allowSubtasks?: boolean;
  systemPrompt: string | null;
  dependsOnTaskId: string | null;
  teamId: string | null;
}

function NewTaskPageContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const fromId = searchParams.get("from");
  const fromFileId = searchParams.get("fromFile");
  // "Create task with this file" (Files → right-click / Actions): a file or folder to reference by
  // its `files/…` path, which the worker copies into the agent's workspace (src/lib/file-refs.ts).
  const attachFileId = searchParams.get("attachFile");
  // "review" = a review-only ticket (src/lib/review-only.ts) — straight into In Review, never run.
  const [tab, setTab] = useState<"manual" | "review">(searchParams.get("mode") === "review" ? "review" : "manual");
  const [loading, setLoading] = useState(false);
  const [isRecurring, setIsRecurring] = useState(false);
  const [cronExpression, setCronExpression] = useState("");
  // "" == unlimited runs (the default). Kept as a string so the number input can be cleared.
  const [maxRuns, setMaxRuns] = useState("");
  const [addToBacklog, setAddToBacklog] = useState(false);
  const [subtaskPreview, setSubtaskPreview] = useState<Array<{ title: string; description: string; context: string; enabled: boolean }> | null>(null);
  const [gitMode, setGitMode] = useState<"branch" | "target" | "main" | "pr">("pr");
  const [targetBranch, setTargetBranch] = useState("");
  const [form, setForm] = useState({
    title: "",
    description: "",
    context: "",
    scheduledFor: "",
    tokenBudget: "",
    costBudget: "",
  });
  const [labels, setLabels] = useState<string[]>([]);
  const [attachments, setAttachments] = useState<TaskAttachment[]>([]);
  const [attachmentsFolder, setAttachmentsFolder] = useState<string>("");
  const [contextFiles, setContextFiles] = useState<TaskContextFile[]>([]);
  const [repos, setRepos] = useState<Repo[]>([]);
  const [repoTests, setRepoTests] = useState<Record<number, RepoTestState>>({});
  const [repoHistory, setRepoHistory] = useState<RepoHistory[]>([]);
  const [promptBuilderOpen, setPromptBuilderOpen] = useState(false);
  const [providerConfigured, setProviderConfigured] = useState<{ configured: boolean; reason: string; throttledUntil?: string | null; throttledProviderName?: string | null } | null>(null);
  const [aiProviderId, setAiProviderId] = useState<string | null>(null);
  const [useSmartProvider, setUseSmartProvider] = useState(false);
  const [taskModel, setTaskModel] = useState<string | null>(null);
  const [dependsOnTaskId, setDependsOnTaskId] = useState<string | null>(null);
  const [teamId, setTeamId] = useState<string | null>(null);
  const [priority, setPriority] = useState<string>(DEFAULT_PRIORITY);
  const [effort, setEffort] = useState<string | null>(null);
  // Explicit per-task tool grants/denials; tools left out follow Settings → Agent Tools.
  const [toolAccess, setToolAccess] = useState<ToolAccessMap>({});
  // Connected accounts the agent may use. Prefilled from the repo's / workload's default
  // until the user changes it; always sent explicitly so the server never overrides it.
  const [connectors, setConnectorsState] = useState<string[]>([]);
  const connectorsTouchedRef = useRef(false);
  const repoConnectorsRef = useRef(false);
  const [connectorWorkloadDefaults, setConnectorWorkloadDefaults] = useState<Record<string, string[]>>({});
  const setConnectors = (v: string[]) => {
    connectorsTouchedRef.current = true;
    setConnectorsState(v);
  };
  const [systemPrompt, setSystemPrompt] = useState<string | null>(null);
  const [createValidationTask, setCreateValidationTask] = useState(false);
  const [allowSubtasks, setAllowSubtasks] = useState(false);
  const [outputType, setOutputType] = useState<OutputType>("repository");
  const [workload, setWorkload] = useState<string>(DEFAULT_WORKLOAD);
  const [workloadOptions, setWorkloadOptions] = useState<WorkloadOptions>({});
  const [storageInputs, setStorageInputs] = useState<StorageInputSpec[]>([]);
  const [storageOutput, setStorageOutput] = useState<StorageOutputSpec>({ mode: "local" });
  const plugin = workloadPluginOrDefault(workload);
  const repoMode = plugin.repoMode(outputType);
  // Once the user (or a restored draft) has picked a workload, a repo's saved default
  // workload no longer overrides it — same convention as gitModeTouchedRef/teamTouchedRef.
  const workloadTouchedRef = useRef(false);
  function applyWorkload(id: string, touched: boolean) {
    if (touched) workloadTouchedRef.current = true;
    setWorkload(id);
    const next = workloadPluginOrDefault(id);
    // Each plugin's workloadOptions use entirely different keys, so there's nothing
    // worth keeping across a switch (unlike attachments/context files/team, which the
    // next workload might still use — those stay in state and are just omitted from
    // the payload when the current plugin's sections don't include them).
    setWorkloadOptions({});
    setOutputType((prev) => ((next.outputTypes as string[]).includes(prev) ? prev : next.defaultOutputType));
    if (!next.storage?.inputs) setStorageInputs([]);
    if (!next.storage?.output) setStorageOutput({ mode: "local" });
  }
  const [draftRestored, setDraftRestored] = useState(false);
  useEffect(() => {
    let cancelled = false;
    fetch("/api/connectors")
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { workloadDefaults?: Record<string, string[]> } | null) => { if (!cancelled && d?.workloadDefaults) setConnectorWorkloadDefaults(d.workloadDefaults); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);
  // The workload's default connectors (Settings → Connectors), until the user or a repo default chose.
  useEffect(() => {
    if (connectorsTouchedRef.current || repoConnectorsRef.current) return;
    setConnectorsState(normalizeConnectorSelection(connectorWorkloadDefaults[workload] ?? []));
  }, [workload, connectorWorkloadDefaults]);
  // Files items this task was seeded from (?fromFile / ?attachFile). Each remembers
  // what it put into the form so "Remove" on the form's "Linked from Files" card can take it out again.
  const [fromFile, setFromFile] = useState<{ name: string; content: string } | null>(null);
  const [attachedFile, setAttachedFile] = useState<{ name: string; path: string; isFolder: boolean; line: string } | null>(null);
  const [homePage, setHomePage] = useState("/tasks");
  const [autoEnhanceDescription, setAutoEnhanceDescription] = useState(false);
  const [autoApplyPreviousRunSettings, setAutoApplyPreviousRunSettings] = useState(false);
  const [isEnhancing, setIsEnhancing] = useState(false);
  const draftSuppressedRef = useRef(false);
  // Advanced Options the user has edited by hand. A saved repo's defaults are
  // only allowed to fill in options that aren't in here, so picking a repo
  // never overwrites a deliberate choice.
  const touchedAdvancedRef = useRef<Set<AdvancedOptionField>>(new Set());
  // Same idea for the "After task completes" choice: once the user (or a
  // duplicated task / restored draft) has picked one, a repo's saved default
  // git mode no longer overrides it.
  const gitModeTouchedRef = useRef(false);
  // And for "Use a team": once the user has toggled it or picked a team, a
  // repo's saved default team no longer overrides it — and switching it off
  // is sent as an explicit `teamId: null` so POST /api/tasks doesn't put the
  // repo default straight back.
  const teamTouchedRef = useRef(false);
  const changeTeamId = (id: string | null) => {
    teamTouchedRef.current = true;
    setTeamId(id);
  };

  useEffect(() => {
    fetch("/api/settings/provider-configured")
      .then((r) => r.json())
      .then((data: { configured: boolean; reason: string; throttledUntil?: string | null; throttledProviderName?: string | null }) => {
        setProviderConfigured(data);
      })
      .catch(() => setProviderConfigured({ configured: true, reason: "" }));
  }, []);

  useEffect(() => {
    fetch("/api/settings")
      .then((r) => r.json())
      .then((data: Record<string, string>) => {
        if (data.home_page && data.home_page !== "/") setHomePage(data.home_page);
        setAutoEnhanceDescription(data.auto_enhance_description === "true");
        setAutoApplyPreviousRunSettings(data.git_auto_apply_previous_run_settings === "true");
        // When the global Smart Provider Picker is enabled, default new tasks to it
        // (unless cloning an existing task, which carries its own provider selection).
        if (!fromId && !fromFileId && !attachFileId && data.smart_provider_picker === "true") {
          setUseSmartProvider(true);
        }
        // Pre-fill the Effort field from the configured default (unless cloning an
        // existing task, which carries over its own effort override instead).
        // …except while the Smart Model & Effort Picker is on: an unset effort is what lets
        // it choose one per task (src/lib/smart-model.ts).
        if (!fromId && !fromFileId && !attachFileId && data.smart_model_picker !== "true") {
          const defaultEffort = normalizeEffort(data.default_effort);
          if (defaultEffort) setEffort(defaultEffort);
        }
      })
      .catch(() => {});
  }, [fromId, fromFileId, attachFileId]);

  // Restore draft from localStorage on mount (only when not cloning another task)
  useEffect(() => {
    if (fromId || fromFileId || attachFileId) return;
    try {
      const raw = localStorage.getItem(DRAFT_KEY);
      if (!raw) return;
      const draft = JSON.parse(raw) as DraftState;
      if (draft.title || draft.description) {
        setForm((f) => ({
          ...f,
          title: draft.title || f.title,
          description: draft.description || f.description,
          context: draft.context || f.context,
          costBudget: draft.costBudget || f.costBudget,
          tokenBudget: draft.tokenBudget || f.tokenBudget,
        }));
        if (draft.labels && draft.labels.length > 0) setLabels(draft.labels);
        if (draft.repos && draft.repos.length > 0) setRepos(draft.repos);
        if (draft.gitMode) {
          setGitMode(draft.gitMode);
          // "pr" is the form's initial value, so it says nothing about intent.
          if (draft.gitMode !== "pr") gitModeTouchedRef.current = true;
        }
        if (draft.targetBranch) setTargetBranch(draft.targetBranch);
        if (draft.workload) {
          workloadTouchedRef.current = true;
          setWorkload(draft.workload);
          if (draft.workloadOptions) setWorkloadOptions(draft.workloadOptions);
        }
        if (draft.outputType) setOutputType(draft.outputType);
        if (draft.priority) setPriority(normalizePriority(draft.priority));
        if (draft.effort) setEffort(normalizeEffortChoice(draft.effort));
        if (draft.toolAccess) setToolAccess(normalizeToolAccess(draft.toolAccess));
        if (draft.connectors) setConnectors(normalizeConnectorSelection(draft.connectors));
        if (draft.aiProviderId) setAiProviderId(draft.aiProviderId);
        if (draft.useSmartProvider) setUseSmartProvider(draft.useSmartProvider);
        if (draft.taskModel) setTaskModel(draft.taskModel);
        if (draft.contextFiles && draft.contextFiles.length > 0) setContextFiles(draft.contextFiles);
        if (draft.isRecurring) setIsRecurring(draft.isRecurring);
        if (draft.cronExpression) setCronExpression(draft.cronExpression);
        if (draft.addToBacklog) setAddToBacklog(draft.addToBacklog);
        if (draft.createValidationTask) setCreateValidationTask(draft.createValidationTask);
        if (draft.allowSubtasks) setAllowSubtasks(draft.allowSubtasks);
        if (draft.systemPrompt) setSystemPrompt(draft.systemPrompt);
        if (draft.dependsOnTaskId) setDependsOnTaskId(draft.dependsOnTaskId);
        if (draft.teamId) {
          setTeamId(draft.teamId);
          teamTouchedRef.current = true;
        }
        setDraftRestored(true);
        setTab("manual");
      }
    } catch { /* ignore malformed draft */ }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Auto-save draft to localStorage whenever key form fields change
  useEffect(() => {
    if (fromId) return; // Don't auto-save when cloning (original task isn't lost)
    const isEmpty = !form.title && !form.description;
    if (isEmpty) {
      localStorage.removeItem(DRAFT_KEY);
      return;
    }
    const timeout = setTimeout(() => {
      if (draftSuppressedRef.current) return;
      const draft: DraftState = {
        title: form.title,
        description: form.description,
        context: form.context,
        costBudget: form.costBudget,
        tokenBudget: form.tokenBudget,
        labels,
        repos,
        gitMode,
        targetBranch,
        outputType,
        workload,
        workloadOptions,
        priority,
        effort,
        toolAccess,
        connectors,
        aiProviderId,
        useSmartProvider,
        taskModel,
        contextFiles,
        isRecurring,
        cronExpression,
        addToBacklog,
        createValidationTask,
        allowSubtasks,
        systemPrompt,
        dependsOnTaskId,
        teamId,
      };
      try { localStorage.setItem(DRAFT_KEY, JSON.stringify(draft)); } catch { /* ignore quota errors */ }
    }, 500);
    return () => clearTimeout(timeout);
  }, [
    form.title,
    form.description,
    form.context,
    form.costBudget,
    form.tokenBudget,
    labels,
    repos,
    gitMode,
    targetBranch,
    outputType,
    workload,
    workloadOptions,
    priority,
    effort,
    toolAccess,
    connectors,
    aiProviderId,
    useSmartProvider,
    taskModel,
    contextFiles,
    isRecurring,
    cronExpression,
    addToBacklog,
    createValidationTask,
    allowSubtasks,
    systemPrompt,
    dependsOnTaskId,
    teamId,
    fromId,
    fromFileId,
  ]);

  function refreshRepoHistory() {
    fetch("/api/repos")
      .then((r) => r.json())
      .then((data) => setRepoHistory(data as RepoHistory[]))
      .catch(() => {});
  }

  useEffect(() => {
    refreshRepoHistory();
  }, []);

  useEffect(() => {
    if (!fromId) return;
    fetch(`/api/tasks/${fromId}`)
      .then((r) => r.json())
      .then((task: { title: string; description: string; context?: string | null; repos?: { url: string; branch?: string | null }[]; cronExpression?: string | null; maxRuns?: number | null; isRecurringTemplate?: boolean; pushToMain?: boolean; targetBranch?: string | null; createPR?: boolean; aiProviderId?: string | null; useSmartProvider?: boolean; model?: string | null; tokenBudget?: number | null; costBudget?: number | null; contextFiles?: string | null; priority?: string | null; effort?: string | null; toolAccess?: string | null; connectors?: string | null; allowSubtasks?: boolean }) => {
        setForm({
          title: task.title,
          description: task.description,
          context: task.context ?? "",
          scheduledFor: "",
          tokenBudget: task.tokenBudget ? String(task.tokenBudget) : "",
          costBudget: task.costBudget ? String(task.costBudget) : "",
        });
        if (task.repos && task.repos.length > 0) {
          setRepos(task.repos.map((r) => ({ url: r.url, branch: r.branch ?? undefined })));
        }
        if (task.isRecurringTemplate && task.cronExpression) {
          setIsRecurring(true);
          setCronExpression(task.cronExpression);
          // Copy the run cap too, but the clone starts its own count from zero.
          setMaxRuns(task.maxRuns ? String(task.maxRuns) : "");
        }
        if (task.targetBranch) { setGitMode("target"); setTargetBranch(task.targetBranch); }
        else if (task.pushToMain) setGitMode("main");
        else if (task.createPR) setGitMode("pr");
        gitModeTouchedRef.current = true;
        setUseSmartProvider(Boolean(task.useSmartProvider));
        setAiProviderId(task.aiProviderId ?? null);
        setTaskModel(task.model ?? null);
        setPriority(normalizePriority(task.priority));
        setEffort(normalizeEffortChoice(task.effort));
        setToolAccess(normalizeToolAccess(task.toolAccess));
        setConnectors(normalizeConnectorSelection(task.connectors));
        setAllowSubtasks(Boolean(task.allowSubtasks));
        // Carry over context-file selection when cloning
        if (task.contextFiles) {
          try {
            const parsed = JSON.parse(task.contextFiles) as TaskContextFile[];
            if (Array.isArray(parsed)) setContextFiles(parsed);
          } catch { /* ignore */ }
        }
        setTab("manual");
      })
      .catch(() => {});
  }, [fromId]);

  // Seed a new task from an uploaded file's contents, e.g. "do what this file recommends".
  useEffect(() => {
    if (!fromFileId) return;
    fetch(`/api/files/${fromFileId}`)
      .then((r) => r.json())
      .then((file: { name: string; content: string | null; isFolder: boolean }) => {
        if (file.isFolder || file.content === null) return;
        const baseName = file.name.replace(/\.[^./]+$/, "");
        setForm((f) => ({
          ...f,
          title: baseName,
          context: file.content ?? "",
        }));
        setFromFile({ name: file.name, content: file.content });
        setTab("manual");
      })
      .catch(() => {});
  }, [fromFileId]);

  // Seed a new task with a Files item (file or folder) as context. Its `files/…` path goes into
  // the context; before the agent starts, the worker copies it into that path in the workspace —
  // any file type or size, and folders recursively.
  useEffect(() => {
    if (!attachFileId) return;
    const id = encodeURIComponent(attachFileId);
    Promise.all([
      fetch(`/api/files/${id}`).then(async (r) => {
        const data = await r.json().catch(() => ({})) as { name?: string; isFolder?: boolean; error?: string };
        if (!r.ok || !data.name) throw new Error(data.error || "File not found");
        return data as { name: string; isFolder?: boolean };
      }),
      fetch(`/api/files/${id}/relative-path`).then(async (r) => {
        const data = await r.json().catch(() => ({})) as { path?: string; error?: string };
        if (!r.ok || !data.path) throw new Error(data.error || "Couldn't get the file's path");
        return data.path;
      }),
    ])
      .then(([file, refPath]) => {
        const isFolder = Boolean(file.isFolder);
        const line = isFolder
          ? `Use the files in the \`${refPath}\` folder as context for this task.`
          : `Use \`${refPath}\` as context for this task.`;
        setForm((f) => ({
          ...f,
          context: f.context.includes(refPath) ? f.context : (f.context ? `${f.context}\n\n${line}` : line),
        }));
        setAttachedFile({ name: file.name, path: refPath, isFolder, line });
        setTab("manual");
      })
      .catch((err) => {
        toast.error(err instanceof Error ? err.message : "Couldn't attach the file");
      });
  }, [attachFileId]);

  const set = (k: string, v: string) => setForm((f) => ({ ...f, [k]: v }));

  // Take text a Files item put into the context back out, leaving whatever else the user wrote.
  const stripFromContext = (text: string) =>
    setForm((f) => ({ ...f, context: text && f.context.includes(text) ? f.context.replace(text, "").replace(/\n{3,}/g, "\n\n").trim() : f.context }));

  // Shown on the form as a "Linked from Files" card, so it's clear the task carries these
  // without opening Advanced Options (where the context text itself is edited). An item drops off
  // once its text is no longer in the context: that's what actually reaches the agent.
  const linkedContext: LinkedContextItem[] = [
    ...(fromFile && form.context.trim() ? [{
      key: "file",
      name: fromFile.name,
      isFolder: false,
      detail: "File contents added to Additional Instructions",
      onRemove: () => { stripFromContext(fromFile.content); setFromFile(null); },
    }] : []),
    ...(attachedFile && form.context.includes(attachedFile.path) ? [{
      key: "attached",
      name: attachedFile.name,
      isFolder: attachedFile.isFolder,
      detail: `Copied into the workspace at ${attachedFile.path}`,
      onRemove: () => { stripFromContext(attachedFile.line); setAttachedFile(null); },
    }] : []),
  ];

  const addRepo = () => setRepos((r) => [...r, { url: "" }]);
  const removeRepo = (i: number) => {
    setRepos((r) => r.filter((_, idx) => idx !== i));
    setRepoTests((t) => {
      const next: Record<number, RepoTestState> = {};
      Object.entries(t).forEach(([k, v]) => {
        const idx = Number(k);
        if (idx < i) next[idx] = v;
        else if (idx > i) next[idx - 1] = v;
      });
      return next;
    });
  };
  const setRepo = (i: number, v: string) => {
    setRepos((r) => r.map((repo, idx) => (idx === i ? { ...repo, url: v } : repo)));
    setRepoTests((t) => ({ ...t, [i]: { status: "idle", output: "" } }));
  };
  const setRepoBranch = (i: number, branch: string) => {
    setRepos((r) => r.map((repo, idx) => (idx === i ? { ...repo, branch: branch || undefined } : repo)));
  };

  // When a repo is picked from the history dropdown, only fill in the URL —
  // remembered settings are applied separately (see applyPreviousRunSettings)
  // via an explicit "Use previous run settings" button, so picking a repo
  // never silently overrides settings the user already chose.
  function selectRepoFromHistory(i: number, entry: RepoHistory) {
    setRepos((r) => r.map((repo, idx) => (idx === i ? { ...repo, url: entry.url } : repo)));
    // When "Auto-apply previous run settings" is enabled globally (Settings →
    // Git), skip the extra "Use previous run settings" click and apply the
    // remembered branch / "after task completes" defaults right away.
    if (autoApplyPreviousRunSettings) applyPreviousRunSettings(i, entry);
    // Applied after the previous-run settings so a repo's *saved* default
    // branch / git mode (configured deliberately on the Repositories page)
    // beats whatever happened to be used last time.
    applyRepoDefaults(entry, i);
  }

  /**
   * Decide what to send for an advanced option that currently has no value.
   *
   * POST /api/tasks fills omitted options in from the repo's saved defaults, so
   * an option the user deliberately cleared has to go over the wire as an
   * explicit `null` — otherwise the repo default would come straight back. An
   * option they never touched is omitted, which is what lets the default apply.
   */
  function clearedIfTouched<T>(field: AdvancedOptionField, value: T | undefined): T | null | undefined {
    if (value !== undefined) return value;
    return touchedAdvancedRef.current.has(field) ? null : undefined;
  }

  /**
   * Prefill this form from the Advanced Options defaults saved for a repo on
   * the Repositories page.
   *
   * A default is only applied when the user hasn't touched that option by hand
   * (tracked in touchedAdvancedRef): an explicit choice always beats a repo
   * default, including when a second repo is added afterwards. Defaults from an
   * earlier repo are *not* protected, so the most recently picked repo wins
   * when two repos both set the same option.
   */
  function applyRepoDefaults(entry: RepoHistory, i: number) {
    const untouched = (field: AdvancedOptionField) => !touchedAdvancedRef.current.has(field);

    // Git defaults. The branch is per repo row, so it's set on the row that was
    // just picked. The "after task completes" mode is deferred to a macrotask
    // for the same reason as in applyPreviousRunSettings (TaskFormContent's
    // branch → target-branch sync effect would otherwise clobber it).
    if (entry.defaultBranch) {
      setRepos((r) => r.map((repo, idx) => (idx === i ? { ...repo, branch: entry.defaultBranch } : repo)));
    }
    if (entry.defaultGitMode && !gitModeTouchedRef.current) {
      const mode = entry.defaultGitMode;
      setTimeout(() => {
        setGitMode(mode);
        setTargetBranch(mode === "target" ? (entry.defaultTargetBranch ?? "") : "");
      }, 0);
    }

    // Context is the one field the user types into directly, so "has the user
    // written anything?" is a better signal than the touched set alone.
    if (entry.defaultContext?.trim() && untouched("context")) {
      setForm((f) => (f.context.trim() ? f : { ...f, context: entry.defaultContext!.trim() }));
    }
    if (entry.defaultPriority && untouched("priority")) setPriority(entry.defaultPriority);
    if (entry.defaultEffort && untouched("effort")) setEffort(entry.defaultEffort);
    if (entry.defaultCostBudget != null && untouched("costBudget")) {
      setForm((f) => ({ ...f, costBudget: String(entry.defaultCostBudget) }));
    }
    if (entry.defaultTokenBudget != null && untouched("tokenBudget")) {
      setForm((f) => ({ ...f, tokenBudget: String(entry.defaultTokenBudget) }));
    }
    // The provider select is auto-populated with the configured default on
    // mount, which isn't a user choice — so this checks the touched set only.
    if (untouched("aiProviderId")) {
      if (entry.defaultUseSmartProvider) {
        setUseSmartProvider(true);
        setAiProviderId(null);
      } else if (entry.defaultAiProviderId) {
        setUseSmartProvider(false);
        setAiProviderId(entry.defaultAiProviderId);
      }
    }
    if (entry.defaultModel && untouched("model")) setTaskModel(entry.defaultModel);
    if (entry.defaultLabels?.length && untouched("labels")) {
      // Merged rather than replaced: labels from a second repo add to the first
      // repo's, the same way the task ends up spanning both repos.
      setLabels((current) => Array.from(new Set([...current, ...entry.defaultLabels!])));
    }
    if (entry.defaultCreateValidationTask && untouched("createValidationTask")) {
      setCreateValidationTask(true);
    }
    if (entry.defaultAllowSubtasks && untouched("allowSubtasks")) {
      setAllowSubtasks(true);
    }
    // Default team: switches "Use a team" on with the repo's team, unless the
    // user already chose (or turned off) a team for this task.
    if (entry.defaultTeamId && !teamTouchedRef.current) setTeamId(entry.defaultTeamId);
    // Default workload: prefills the workload picker when this repo is picked, unless
    // the user already chose one for this task.
    if (entry.defaultWorkload && !workloadTouchedRef.current) applyWorkload(entry.defaultWorkload, false);
    // Default connectors: prefilled unless the user already picked some for this task.
    if (entry.defaultConnectors?.length && !connectorsTouchedRef.current) {
      repoConnectorsRef.current = true;
      setConnectorsState(normalizeConnectorSelection(entry.defaultConnectors));
    }
  }

  // Fired by the "Use previous run settings" button: prepopulate the branch
  // the repo was last cloned at and the "after task completes" setting last
  // used with it (create PR / push to main / push to a target branch / plain
  // agent branch). Deferred to a macrotask so it runs after TaskFormContent's
  // own effect that auto-syncs targetBranch from the repo's clone branch
  // (otherwise that effect would clobber the remembered target branch right
  // after we set it).
  function applyPreviousRunSettings(i: number, entry: RepoHistory) {
    setRepos((r) => r.map((repo, idx) => (idx === i ? { ...repo, branch: entry.lastBranch ?? repo.branch } : repo)));
    if (!entry.lastGitMode) return;
    setTimeout(() => {
      setGitMode(entry.lastGitMode!);
      setTargetBranch(entry.lastGitMode === "target" ? (entry.lastTargetBranch ?? "") : "");
    }, 0);
  }

  async function testRepo(i: number, url: string) {
    setRepoTests((t) => ({ ...t, [i]: { status: "testing", output: "" } }));
    try {
      const res = await fetch("/api/git/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url }),
      });
      const data = await res.json() as { ok: boolean; output: string };
      setRepoTests((t) => ({
        ...t,
        [i]: { status: data.ok ? "ok" : "error", output: data.output },
      }));
    } catch (err) {
      setRepoTests((t) => ({
        ...t,
        [i]: { status: "error", output: err instanceof Error ? err.message : "Request failed" },
      }));
    }
  }

  async function handleCreateSubtasks(subtasks: Array<{ title: string; description: string; context: string; enabled: boolean }>) {
    if (providerConfigured && !providerConfigured.configured) {
      throw new Error(providerConfigured.reason || "Configure an AI provider in Settings → AI first");
    }
    const filteredRepos = repos.filter((r) => r.url).map((r) => ({
      url: r.url,
      alias: deriveAlias(r.url),
      branch: r.branch || undefined,
    }));
    let previousId: string | null = null;
    for (const subtask of subtasks) {
      // Merge parent additional instructions with the AI-generated subtask context so
      // user-specified constraints apply to every subtask.
      const mergedContext = [form.context.trim(), subtask.context.trim()]
        .filter(Boolean)
        .join("\n\n") || undefined;

      const res = await fetch("/api/tasks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: subtask.title,
          description: subtask.description,
          context: mergedContext,
          repos: filteredRepos,
          pushToMain: gitMode === "main",
          targetBranch: gitMode === "target" ? targetBranch.trim() : null,
          createPR: gitMode === "pr",
          isEnabled: subtask.enabled,
          aiProviderId: aiProviderId || undefined,
          model: taskModel || undefined,
          dependsOnTaskId: previousId || undefined,
          outputType,
          workload,
          priority,
          effort,
          toolAccess,
          connectors,
        }),
      });
      if (!res.ok) throw new Error(await res.text());
      const created = await res.json() as { id: string };
      previousId = created.id;
    }
    draftSuppressedRef.current = true;
    try { localStorage.removeItem(DRAFT_KEY); } catch { /* ignore */ }
    getAnalytics()?.capture("task_created", {
      source: "subtasks",
      count: subtasks.length,
      provider_mode: aiProviderId ? "pinned" : "default",
      uses_team: false,
      recurring: false,
      repo_count: filteredRepos.length,
      git_output: gitMode,
      priority,
      effort,
    });
    toast.success(`Created ${subtasks.length} linked subtasks`);
    // If the homepage is the new-task page itself, navigate to /tasks so the form closes.
    router.push(homePage === "/tasks/new" ? tasksHomeHref(homePage) : homePage);
  }

  // Workload-specific part of the create payload. Sections the current plugin doesn't
  // show are sent as "unset" so hidden state from a previous workload never leaks in.
  function workloadPayload() {
    const has = (section: string) => (plugin.sections as string[]).includes(section);
    return {
      workload,
      workloadOptions: plugin.fields && plugin.fields.length > 0 ? workloadOptions : undefined,
      storageInputs: plugin.storage?.inputs && has("storageInput") && storageInputs.length > 0 ? storageInputs : undefined,
      storageOutput: plugin.storage?.output && has("storageOutput") && storageOutput.mode !== "local" ? storageOutput : undefined,
      ...(has("gitMode") ? {} : { pushToMain: false, targetBranch: null, createPR: false }),
      ...(has("team") ? {} : { teamId: null }),
      ...(has("attachments") ? {} : { attachments: undefined, attachmentsFolder: undefined }),
      ...(has("contextFiles") ? {} : { contextFiles: undefined }),
      ...(has("subtasks") ? {} : { allowSubtasks: undefined }),
      ...(has("validationTask") ? {} : { createValidationTask: undefined }),
    };
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (providerConfigured && !providerConfigured.configured) {
      toast.error(providerConfigured.reason || "Configure an AI provider in Settings → AI first");
      return;
    }
    if (!form.description.trim()) {
      toast.error("Please enter a description");
      return;
    }
    if (gitMode === "target" && !targetBranch.trim()) {
      toast.error("Enter a branch name");
      return;
    }
    if ((outputType === "repository" || repoMode === "required") && repos.filter((r) => r.url.trim()).length === 0) {
      toast.error("Add at least one Git repository, it's required for \"Commit to repository\" tasks");
      return;
    }
    setLoading(true);
    try {
      // If the task was split into subtasks, create those instead of a single task —
      // the "Split into subtasks" preview no longer has its own create button, so this
      // is the only path that turns the preview into real tasks.
      if (subtaskPreview && subtaskPreview.length >= 2) {
        await handleCreateSubtasks(subtaskPreview);
        return;
      }

      // Auto-generate title from description if none was provided
      let finalTitle = form.title.trim();
      if (!finalTitle && form.description.trim()) {
        try {
          const suggestRes = await fetch("/api/tasks/suggest-title", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ description: form.description, context: form.context || undefined, providerId: aiProviderId || undefined }),
          });
          const suggestData = await suggestRes.json() as { title?: string };
          if (suggestData.title) {
            finalTitle = suggestData.title;
            set("title", finalTitle);
          }
        } catch { /* fall back to truncated description */ }
      }
      // Fallback: use first 80 chars of description if still no title
      if (!finalTitle) finalTitle = form.description.slice(0, 80);

      // Auto-enhance description if the setting is enabled
      let finalDescription = form.description;
      if (autoEnhanceDescription && form.description.trim()) {
        setIsEnhancing(true);
        try {
          const enhanceRes = await fetch("/api/tasks/enhance-description", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ title: finalTitle, description: form.description, providerId: aiProviderId || undefined }),
          });
          const enhanceData = await enhanceRes.json() as { description?: string };
          if (enhanceData.description) {
            finalDescription = enhanceData.description;
            set("description", finalDescription);
          }
        } catch { /* fall back to original description */ } finally {
          setIsEnhancing(false);
        }
      }
      // Fallback: use first 80 chars of description if still no title
      if (!finalTitle) finalTitle = form.description.slice(0, 80);

      const res = await fetch("/api/tasks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...form,
          title: finalTitle,
          description: finalDescription,
          context: form.context || undefined,
          tokenBudget: clearedIfTouched("tokenBudget", form.tokenBudget ? parseInt(form.tokenBudget, 10) : undefined),
          costBudget: clearedIfTouched("costBudget", form.costBudget ? parseFloat(form.costBudget) : undefined),
          attachments: attachments.length > 0 ? attachments : undefined,
          attachmentsFolder: attachmentsFolder.trim() || undefined,
          contextFiles: contextFiles.length > 0 ? contextFiles : undefined,
          labels: clearedIfTouched("labels", labels.length > 0 ? labels : undefined),
          scheduledFor: !isRecurring && form.scheduledFor ? new Date(form.scheduledFor).toISOString() : undefined,
          isRecurringTemplate: isRecurring,
          cronExpression: isRecurring ? cronExpression : undefined,
          maxRuns: isRecurring ? (maxRuns.trim() || null) : undefined,
          pushToMain: gitMode === "main",
          targetBranch: gitMode === "target" ? targetBranch.trim() : null,
          createPR: gitMode === "pr",
          isEnabled: !addToBacklog,
          aiProviderId: useSmartProvider ? null : clearedIfTouched("aiProviderId", aiProviderId || undefined),
          useSmartProvider: useSmartProvider || undefined,
          model: clearedIfTouched("model", taskModel || undefined),
          dependsOnTaskId: dependsOnTaskId || undefined,
          teamId: teamId || (teamTouchedRef.current ? null : undefined),
          priority,
          effort: clearedIfTouched("effort", effort || undefined),
          toolAccess,
          connectors: (plugin.sections as string[]).includes("connectors") ? connectors : [],
          systemPrompt: systemPrompt || undefined,
          createValidationTask: clearedIfTouched("createValidationTask", createValidationTask || undefined),
          allowSubtasks: clearedIfTouched("allowSubtasks", allowSubtasks || undefined),
          outputType,
          // Only the current workload's fields go in the payload: anything a previously
          // picked workload left in state (storage, team, git mode…) is dropped here.
          ...workloadPayload(),
          repos: repoMode === "hidden" ? [] : repos.filter((r) => r.url).map((r) => ({ url: r.url, alias: deriveAlias(r.url), branch: r.branch || undefined })),
        }),
      });
      if (!res.ok) throw new Error(await res.text());
      const created = await res.json() as { id: string; isRecurringTemplate?: boolean };
      draftSuppressedRef.current = true;
      try { localStorage.removeItem(DRAFT_KEY); } catch { /* ignore */ }
      getAnalytics()?.capture("task_created", {
        source: "form",
        provider_mode: useSmartProvider ? "smart" : aiProviderId ? "pinned" : "default",
        uses_team: Boolean(teamId),
        recurring: isRecurring,
        repo_count: repos.filter((r) => r.url).length,
        git_output: gitMode,
        priority,
        effort,
        backlog: addToBacklog,
      });
      toast.success("Task created");
      // If the homepage is the new-task page itself, navigate to the created task
      // (or /tasks for recurring templates) so the form actually closes.
      const destination = homePage === "/tasks/new"
        ? (isRecurring ? tasksHomeHref(homePage) : `/tasks/${created.id}`)
        : homePage;
      router.push(destination);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to create task");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="w-full">
      <h1 className="text-2xl font-bold mb-6">New Task</h1>

      {tab !== "review" && providerConfigured && !providerConfigured.configured && (
        <div className="mb-6 rounded-lg border border-yellow-600/50 bg-yellow-600/10 px-4 py-3 text-sm text-yellow-400">
          <strong>AI provider not configured.</strong>{" "}
          {providerConfigured.reason}{" "}
          <a href="/settings/ai" className="underline hover:text-yellow-300">Go to AI settings →</a>
        </div>
      )}

      {tab !== "review" && providerConfigured?.configured && providerConfigured.throttledUntil && (
        <div className="mb-6 rounded-lg border border-blue-600/50 bg-blue-600/10 px-4 py-3 text-sm text-blue-400">
          <strong>All providers are rate-limited.</strong>{" "}
          You can still create this task — it will queue and start automatically when{" "}
          {providerConfigured.throttledProviderName ?? "the provider"} resets at{" "}
          {new Date(providerConfigured.throttledUntil).toLocaleString()}.
        </div>
      )}

      {draftRestored && (
        <div className="mb-4 flex items-center justify-between rounded-lg border border-sky-500/40 bg-sky-500/10 px-4 py-2.5 text-sm text-sky-400">
          <span>✦ Draft restored from your last session.</span>
          <button
            type="button"
            className="ml-4 text-sky-400/60 hover:text-sky-400 text-xs"
            onClick={() => {
              setDraftRestored(false);
              setForm({ title: "", description: "", context: "", scheduledFor: "", tokenBudget: "", costBudget: "" });
              setLabels([]);
              setRepos([]);
              setGitMode("pr");
              gitModeTouchedRef.current = false;
              setTargetBranch("");
              setOutputType("repository");
              setWorkload(DEFAULT_WORKLOAD);
              workloadTouchedRef.current = false;
              setWorkloadOptions({});
              setStorageInputs([]);
              setStorageOutput({ mode: "local" });
              setPriority(DEFAULT_PRIORITY);
              setEffort(null);
              setToolAccess({});
              setConnectorsState([]);
              connectorsTouchedRef.current = false;
              repoConnectorsRef.current = false;
              setAiProviderId(null);
              setUseSmartProvider(false);
              setTaskModel(null);
              setContextFiles([]);
              setIsRecurring(false);
              setCronExpression("");
              setAddToBacklog(false);
              setCreateValidationTask(false);
              setAllowSubtasks(false);
              setSystemPrompt(null);
              setDependsOnTaskId(null);
              setTeamId(null);
              teamTouchedRef.current = false;
              try { localStorage.removeItem(DRAFT_KEY); } catch { /* ignore */ }
            }}
          >
            Discard draft
          </button>
        </div>
      )}

      <div className="mb-6 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex gap-1 bg-muted rounded-lg p-1 w-full sm:w-fit">
        <button
          type="button"
          onClick={() => setTab("manual")}
          className={`flex-1 sm:flex-none px-4 py-1.5 rounded-md text-sm font-medium transition-colors ${
            tab === "manual"
              ? "bg-background text-foreground shadow-sm"
              : "text-muted-foreground hover:text-foreground"
          }`}
        >
          Manual
        </button>
        <button
          type="button"
          onClick={() => setTab("review")}
          title="A reminder to review work done elsewhere: goes straight to In Review and never runs an agent"
          className={`flex-1 sm:flex-none px-4 py-1.5 rounded-md text-sm font-medium transition-colors ${
            tab === "review"
              ? "bg-background text-foreground shadow-sm"
              : "text-muted-foreground hover:text-foreground"
          }`}
        >
          Review only
        </button>
      </div>
      <Link href="/chat" className="text-sm text-muted-foreground hover:text-foreground transition-colors">
        Rather describe it? Ask the assistant in Chat →
      </Link>
      </div>

      {tab === "review" && (
        <ReviewTaskForm mode="create" cancelHref={homePage} />
      )}

      <form onSubmit={handleSubmit} className={`flex flex-col gap-6 ${tab !== "manual" ? "hidden" : ""}`}>
          <WorkloadPicker value={workload} onChange={(id) => applyWorkload(id, true)} />
          <TaskFormContent
            workload={workload}
            sections={plugin.sections}
            allowedOutputTypes={plugin.outputTypes}
            repoMode={repoMode}
            descriptionPlaceholder={plugin.descriptionPlaceholder}
            workloadFields={plugin.fields}
            workloadOptions={workloadOptions}
            onWorkloadOptionsChange={setWorkloadOptions}
            storageAllowed={plugin.storage}
            storageInputs={storageInputs}
            onStorageInputsChange={setStorageInputs}
            storageOutput={storageOutput}
            onStorageOutputChange={setStorageOutput}
            title={form.title}
            description={form.description}
            context={form.context}
            isRecurring={isRecurring}
            cronExpression={cronExpression}
            maxRuns={maxRuns}
            scheduledFor={form.scheduledFor}
            tokenBudget={form.tokenBudget}
            costBudget={form.costBudget}
            attachments={attachments}
            attachmentsFolder={attachmentsFolder}
            contextFiles={contextFiles}
            gitMode={gitMode}
            targetBranch={targetBranch}
            repos={repos}
            repoTests={repoTests}
            repoHistory={repoHistory}
            addToBacklog={addToBacklog}
            onChange={set}
            onIsRecurringChange={setIsRecurring}
            onCronExpressionChange={setCronExpression}
            onMaxRunsChange={setMaxRuns}
            onGitModeChange={setGitMode}
            onGitModeTouched={() => { gitModeTouchedRef.current = true; }}
            onTargetBranchChange={setTargetBranch}
            onAddToBacklogChange={setAddToBacklog}
            onAddRepo={addRepo}
            onRemoveRepo={removeRepo}
            onSetRepo={setRepo}
            onSetRepoBranch={setRepoBranch}
            onTestRepo={testRepo}
            onSelectRepoHistory={selectRepoFromHistory}
            onApplyRepoHistory={applyPreviousRunSettings}
            onAttachmentsChange={setAttachments}
            onAttachmentsFolderChange={setAttachmentsFolder}
            onContextFilesChange={setContextFiles}
            linkedContext={linkedContext}
            labels={labels}
            onLabelsChange={setLabels}
            showRecurringToggle={true}
            showTokenBudget={false}
            showCostBudget={true}
            showScheduleAsToggle={true}
            onOpenPromptBuilder={() => setPromptBuilderOpen(true)}
            providerConfigured={providerConfigured}
            aiProviderId={aiProviderId}
            onAiProviderIdChange={setAiProviderId}
            useSmartProvider={useSmartProvider}
            onUseSmartProviderChange={setUseSmartProvider}
            taskModel={taskModel}
            onTaskModelChange={setTaskModel}
            dependsOnTaskId={dependsOnTaskId}
            onDependsOnTaskIdChange={setDependsOnTaskId}
            teamId={teamId}
            onTeamIdChange={changeTeamId}
            priority={priority}
            onPriorityChange={setPriority}
            effort={effort}
            onEffortChange={setEffort}
            toolAccess={toolAccess}
            onToolAccessChange={setToolAccess}
            connectors={connectors}
            onConnectorsChange={setConnectors}
            onSubtaskPreviewChange={setSubtaskPreview}
            systemPrompt={systemPrompt}
            onSystemPromptChange={setSystemPrompt}
            createValidationTask={createValidationTask}
            onCreateValidationTaskChange={setCreateValidationTask}
            allowSubtasks={allowSubtasks}
            onAllowSubtasksChange={setAllowSubtasks}
            onRepoHistoryRefresh={refreshRepoHistory}
            onAdvancedFieldTouched={(field) => touchedAdvancedRef.current.add(field)}
            outputType={outputType}
            onOutputTypeChange={setOutputType}
            autoEnhanceDescription={autoEnhanceDescription}
            isEnhancing={isEnhancing}
          />
          <div className="flex gap-3 justify-end">
            <Link href={homePage} className={buttonVariants({ variant: "ghost" })}>Cancel</Link>
            <Button type="submit" disabled={loading || isEnhancing}>
              {isEnhancing
                ? "Enhancing..."
                : loading
                  ? "Creating..."
                  : subtaskPreview && subtaskPreview.length >= 2
                    ? `Create ${subtaskPreview.length} subtasks`
                    : addToBacklog ? "Add to Backlog" : "Create Task"}
            </Button>
          </div>
        </form>

      {promptBuilderOpen && (
        <PromptBuilderModal
          initialDescription={form.description}
          repoHistory={repoHistory}
          onUsePrompt={(prompt) => {
            const previousDescription = form.description;
            set("description", prompt);
            setPromptBuilderOpen(false);
            toast.success("Prompt applied", {
              action: {
                label: "Undo",
                onClick: () => set("description", previousDescription),
              },
            });
          }}
          onClose={() => setPromptBuilderOpen(false)}
        />
      )}
    </div>
  );
}

export default function NewTaskPage() {
  return (
    <Suspense>
      <NewTaskPageContent />
    </Suspense>
  );
}
