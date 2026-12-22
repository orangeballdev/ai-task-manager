"use client";
import { copyToClipboard } from "@/lib/clipboard";
import { useState, useEffect, useCallback, useSyncExternalStore, type Dispatch, type SetStateAction } from "react";
import { fetchJson } from "@/lib/fetch-json";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { CardGrid } from "@/components/ui/card-grid";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { toast } from "sonner";
import { Copy, Pencil, Trash2, Plus, X, RefreshCw, ChevronDown, Activity } from "lucide-react";
import Link from "next/link";
import { webhookTriggerPath } from "@/lib/webhook-ids";

interface Webhook {
  id: string;
  name: string;
  // Trigger URL id (a generated UUID) and, for webhooks created before UUIDs, the old slug
  // that still works until it's retired.
  publicId: string;
  legacySlug: string | null;
  // The owning account; null = unowned (visible to everyone, adopted on the next edit).
  createdByUserId: string | null;
  secretToken: string;
  secretHeader: string;
  taskTitle: string;
  taskDescription: string;
  taskContext: string | null;
  repoUrl: string | null;
  repoAlias: string | null;
  repoBranch: string | null;
  mode: WebhookMode;
  reviewOnUpdate: boolean;
  // Assistant mode (src/lib/webhook-assistant.ts).
  assistantInstructions: string | null;
  runAsUserId: string | null;
  allowedActions: string[] | null;
  effectiveAllowedActions: string[];
  maxTasksPerEvent: number;
  rateLimitPerHour: number;
  isEnabled: boolean;
  createdAt: string;
}

type WebhookMode = "task" | "pr_review" | "assistant";

interface ActionOptions {
  actions: string[];
  defaults: string[];
  destructive: string[];
  defaultMaxTasksPerEvent: number;
  defaultRateLimitPerHour: number;
}

interface AppUser {
  id: string;
  email: string;
  name: string | null;
  current?: boolean;
}

const FALLBACK_ACTION_OPTIONS: ActionOptions = {
  actions: ["create_tasks", "start_task", "send_task_message", "update_task"],
  defaults: ["create_tasks", "start_task", "send_task_message", "update_task"],
  destructive: ["delete_task", "delete_file", "remove_repository", "delete_team", "delete_skill"],
  defaultMaxTasksPerEvent: 5,
  defaultRateLimitPerHour: 30,
};

interface FormState {
  name: string;
  secretToken: string;
  secretHeader: string;
  taskTitle: string;
  taskDescription: string;
  taskContext: string;
  repoUrl: string;
  repoBranch: string;
  mode: WebhookMode;
  reviewOnUpdate: boolean;
  assistantInstructions: string;
  // "" = the webhook's owner.
  runAsUserId: string;
  allowedActions: string[];
  maxTasksPerEvent: number;
  rateLimitPerHour: number;
  isEnabled: boolean;
}

interface Template {
  label: string;
  fields: Partial<Omit<FormState, "name" | "secretToken" | "isEnabled" | "secretHeader">>;
  secretHeader?: string;
}

// Pull request review presets. The receiver parses GitHub, GitLab and Bitbucket PR events
// itself (src/lib/pr-webhook.ts) and posts the review back on the PR, so these only pick
// the mode and clear the templates (blank = built from the PR).
const TEMPLATES: Template[] = [
  {
    label: "Assistant: Sentry errors → fix task",
    fields: {
      mode: "assistant",
      assistantInstructions:
        "For new Sentry errors, find the repository the error comes from (match the Sentry project to a saved repository), " +
        "create one fix task with the error, the stack trace and the link to the issue in its description, and start it. " +
        "Ignore resolved or ignored issues.",
    },
  },
  {
    label: "Assistant: GitHub issues → triage",
    fields: {
      mode: "assistant",
      assistantInstructions:
        "For newly opened GitHub issues labelled bug, create a task on that repository to reproduce and fix it, and start it. " +
        "For other issues, do nothing and say why.",
    },
  },
  {
    label: "Pull request review (GitHub, GitLab, Bitbucket)",
    fields: { mode: "pr_review", taskTitle: "", taskDescription: "", taskContext: "", repoUrl: "", repoBranch: "" },
  },
  {
    label: "Pull request review + team guidelines",
    fields: {
      mode: "pr_review",
      taskTitle: "",
      taskDescription: "",
      taskContext:
        "Review guidelines:\n" +
        "- Focus on correctness, security and missing tests; skip style nits a linter would catch.\n" +
        "- Say clearly whether the PR is ready to merge.",
      repoUrl: "",
      repoBranch: "",
    },
  },
];

const PROVIDER_SETUP: { name: string; steps: string[] }[] = [
  {
    name: "GitLab",
    steps: [
      "Project → Settings → Webhooks → Add new webhook.",
      "URL: the trigger URL below. Secret token: this webhook's secret token.",
      "Trigger: Merge request events.",
    ],
  },
  {
    name: "Bitbucket Cloud",
    steps: [
      "Repository settings → Webhooks → Add webhook.",
      "URL: the trigger URL below. Secret: this webhook's secret token (Bitbucket signs each delivery with it).",
      "Triggers: Pull Request → Created and Updated.",
    ],
  },
  {
    name: "Bitbucket Data Center",
    steps: [
      "Repository settings → Webhooks → Create webhook.",
      "URL: the trigger URL below. Secret: this webhook's secret token.",
      "Events: Pull request → Opened and Source branch updated.",
    ],
  },
  {
    name: "GitHub",
    steps: [
      "Repository → Settings → Webhooks → Add webhook, content type application/json.",
      "Payload URL: the trigger URL below. Secret: this webhook's secret token.",
      "Events: Let me select individual events → Pull requests.",
    ],
  },
];

const emptyForm = (): FormState => ({
  name: "",
  secretToken: globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2) + Date.now().toString(36),
  secretHeader: "X-Webhook-Secret",
  taskTitle: "",
  taskDescription: "",
  taskContext: "",
  repoUrl: "",
  repoBranch: "",
  mode: "task",
  reviewOnUpdate: true,
  assistantInstructions: "",
  runAsUserId: "",
  allowedActions: [...FALLBACK_ACTION_OPTIONS.defaults],
  maxTasksPerEvent: FALLBACK_ACTION_OPTIONS.defaultMaxTasksPerEvent,
  rateLimitPerHour: FALLBACK_ACTION_OPTIONS.defaultRateLimitPerHour,
  isEnabled: true,
});

type WebhookLogEntry = { at: string; type: string; tool?: string; error?: string; isError?: boolean; denied?: boolean; title?: string; text?: string; message?: string; status?: string; reason?: string };

interface WebhookEvent {
  id: string;
  status: string;
  taskId: string | null;
  taskIds?: string[];
  errorMessage: string | null;
  eventType?: string | null;
  conversationId?: string | null;
  log?: WebhookLogEntry[];
  createdAt: string;
}

/** One line of an assistant run's audit log. */
function logLine(e: WebhookLogEntry): string {
  switch (e.type) {
    case "tool_call": return `→ ${e.tool}`;
    case "tool_result": return e.denied ? `✕ ${e.tool} denied: ${e.error}` : e.isError ? `✕ ${e.tool}: ${e.error ?? "error"}` : `✓ ${e.tool}`;
    case "confirmation_required": return `… ${e.tool} needs approval: ${e.title}`;
    case "auto_approved": return `✓ auto-approved ${e.tool}: ${e.title}`;
    case "action_result": return `${e.status === "executed" ? "✓" : "✕"} ${e.tool} ${e.status}${e.error ? `: ${e.error}` : ""}`;
    case "left_pending": return `… ${e.tool} left pending: ${e.reason}`;
    case "error": return `✕ ${e.message}`;
    case "reply": return `“${e.text}”`;
    default: return e.type;
  }
}

function AssistantEventDetails({ event }: { event: WebhookEvent }) {
  const [open, setOpen] = useState(false);
  const log = event.log ?? [];
  return (
    <div className="flex flex-col gap-1 min-w-0">
      <div className="flex items-center gap-2 min-w-0">
        {event.eventType && <span className="font-mono text-muted-foreground truncate">{event.eventType}</span>}
        {event.conversationId && (
          <Link href={`/chat?c=${event.conversationId}`} className="text-blue-400 hover:underline shrink-0">conversation</Link>
        )}
        {(event.taskIds ?? []).map((id) => (
          <Link key={id} href={`/tasks/${id}`} className="text-blue-400 hover:underline shrink-0">task/{id.slice(0, 8)}</Link>
        ))}
        {log.length > 0 && (
          <button type="button" onClick={() => setOpen((o) => !o)} className="text-muted-foreground hover:text-foreground shrink-0">
            {open ? "hide log" : `log (${log.length})`}
          </button>
        )}
      </div>
      {event.errorMessage && <span className="text-muted-foreground truncate" title={event.errorMessage}>{event.errorMessage}</span>}
      {open && (
        <ol className="flex flex-col gap-0.5 font-mono text-[11px] text-muted-foreground border-l border-border pl-2">
          {log.map((e, i) => <li key={i} className="break-words">{logLine(e)}</li>)}
        </ol>
      )}
    </div>
  );
}

// window.location.origin never changes for the lifetime of the page.
const subscribeToNothing = () => () => {};

function TriggerUrl({ id, legacy = false }: { id: string; legacy?: boolean }) {
  // "" during SSR/hydration, the real origin once on the client.
  const origin = useSyncExternalStore(subscribeToNothing, () => window.location.origin, () => "");
  const url = `${origin}${webhookTriggerPath(id)}`;
  return (
    <div className="flex items-center gap-1.5 min-w-0">
      <code className={`text-xs truncate flex-1 ${legacy ? "text-yellow-600 dark:text-yellow-500 line-through decoration-yellow-500/40" : "text-muted-foreground"}`}>{url}</code>
      <button
        type="button"
        onClick={() => copyToClipboard(url).then(() => toast.success("URL copied"), () => toast.error("Failed to copy to clipboard"))}
        className="shrink-0 text-muted-foreground hover:text-foreground transition-colors"
        title="Copy URL"
      >
        <Copy className="size-3.5" />
      </button>
    </div>
  );
}

const statusColors: Record<string, string> = {
  success: "text-green-500",
  unauthorized: "text-yellow-500",
  error: "text-red-500",
  ignored: "text-muted-foreground",
  accepted: "text-blue-400",
  running: "text-blue-400",
  duplicate: "text-muted-foreground",
  rate_limited: "text-yellow-500",
};

function WebhookRow({
  webhook,
  onEdit,
  onDelete,
  onToggle,
  onRetireLegacy,
  deletingId,
}: {
  webhook: Webhook;
  onEdit: (w: Webhook) => void;
  onDelete: (id: string) => void;
  onToggle: (w: Webhook) => void;
  onRetireLegacy: (w: Webhook) => void;
  deletingId: string | null;
}) {
  const [eventsOpen, setEventsOpen] = useState(false);
  const [events, setEvents] = useState<WebhookEvent[]>([]);
  const [eventsLoading, setEventsLoading] = useState(false);

  async function loadEvents() {
    setEventsLoading(true);
    try {
      const res = await fetch(`/api/webhooks/${webhook.id}/events`);
      const data = await res.json();
      setEvents(Array.isArray(data) ? data : []);
      if (!Array.isArray(data)) toast.error(data?.error ?? "Failed to load events");
    } catch {
      toast.error("Failed to load events");
    } finally {
      setEventsLoading(false);
    }
  }

  function toggleEvents() {
    if (!eventsOpen) loadEvents();
    setEventsOpen((o) => !o);
  }

  return (
    <Card>
      <CardContent className="py-3 px-4">
        <div className="flex items-start justify-between gap-3">
          <div className="flex flex-col gap-1 min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium break-words min-w-0">{webhook.name}</span>
              <Badge variant={webhook.isEnabled ? "default" : "secondary"} className="text-xs">
                {webhook.isEnabled ? "enabled" : "disabled"}
              </Badge>
              {webhook.mode === "pr_review" ? (
                <Badge variant="outline" className="text-xs">PR review</Badge>
              ) : webhook.mode === "assistant" ? (
                <Badge variant="outline" className="text-xs">Assistant</Badge>
              ) : (
                <span className="text-xs text-muted-foreground font-mono">{webhook.secretHeader}</span>
              )}
              {!webhook.createdByUserId && (
                <Badge variant="outline" className="text-xs" title="Created before webhooks had owners, or while signed out. Anyone can see and edit it; the next signed-in account to edit it becomes its owner.">
                  no owner
                </Badge>
              )}
            </div>
            <TriggerUrl id={webhook.publicId} />
            {webhook.legacySlug && (
              <div className="flex flex-col gap-1 rounded-md border border-yellow-500/30 bg-yellow-500/5 px-2 py-1.5">
                <p className="text-xs text-yellow-700 dark:text-yellow-400">
                  Old URL still accepted. Point your integration at the URL above, then retire the old one — it can be guessed from the webhook&apos;s name.
                </p>
                <div className="flex items-center gap-2">
                  <div className="min-w-0 flex-1"><TriggerUrl id={webhook.legacySlug} legacy /></div>
                  <Button variant="outline" size="sm" className="text-xs h-6 px-2 shrink-0" onClick={() => onRetireLegacy(webhook)}>
                    Retire old URL
                  </Button>
                </div>
              </div>
            )}
            <p className="text-xs text-muted-foreground truncate">
              {webhook.mode === "pr_review"
                ? webhook.taskTitle || "Reviews opened and updated pull requests, posts the review as a PR comment"
                : webhook.mode === "assistant"
                  ? webhook.assistantInstructions || "Each signed delivery starts an assistant chat that decides what to do"
                  : webhook.taskTitle}
            </p>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={toggleEvents}
              className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors px-2 py-1 rounded hover:bg-muted"
              title="View event log"
            >
              <Activity className="size-3.5" />
              <ChevronDown className={`size-3 transition-transform ${eventsOpen ? "rotate-180" : ""}`} />
            </button>
            <Button variant="ghost" size="sm" className="text-xs h-7 px-2" onClick={() => onToggle(webhook)}>
              {webhook.isEnabled ? "Disable" : "Enable"}
            </Button>
            <Button variant="ghost" size="icon" className="size-7" onClick={() => onEdit(webhook)}>
              <Pencil className="size-3.5" />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="size-7 text-destructive hover:text-destructive"
              onClick={() => onDelete(webhook.id)}
              disabled={deletingId === webhook.id}
            >
              <Trash2 className="size-3.5" />
            </Button>
          </div>
        </div>

        {eventsOpen && (
          <div className="mt-3 border-t border-border pt-3">
            <div className="flex items-center justify-between mb-2">
              <span className="text-xs font-medium text-muted-foreground">Recent events</span>
              <button
                type="button"
                onClick={loadEvents}
                disabled={eventsLoading}
                className="text-xs text-muted-foreground hover:text-foreground transition-colors disabled:opacity-50"
              >
                {eventsLoading ? "Loading..." : "Refresh"}
              </button>
            </div>
            {eventsLoading ? null : events.length === 0 ? (
              <p className="text-xs text-muted-foreground">No events recorded yet.</p>
            ) : (
              <div className="flex flex-col gap-1">
                {events.map((event) => (
                  <div key={event.id} className="flex items-start gap-3 text-xs">
                    <span className="text-muted-foreground shrink-0 w-36 tabular-nums">
                      {new Date(event.createdAt).toLocaleString()}
                    </span>
                    <span className={`shrink-0 w-20 font-medium ${statusColors[event.status] ?? "text-muted-foreground"}`}>
                      {event.status}
                    </span>
                    {webhook.mode === "assistant" && (event.conversationId || event.log?.length) ? (
                      <AssistantEventDetails event={event} />
                    ) : event.taskId ? (
                      <Link href={`/tasks/${event.taskId}`} className="text-blue-400 hover:underline truncate" title={event.errorMessage ?? undefined}>
                        task/{event.taskId.slice(0, 8)}
                      </Link>
                    ) : event.errorMessage ? (
                      <span className="text-muted-foreground truncate" title={event.errorMessage}>
                        {event.errorMessage}
                      </span>
                    ) : null}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

/** Assistant mode's settings: instructions, run-as account and guardrails. */
function AssistantSettings({
  form,
  setForm,
  options,
  users,
}: {
  form: FormState;
  setForm: Dispatch<SetStateAction<FormState>>;
  options: ActionOptions;
  users: AppUser[];
}) {
  const toggle = (action: string, on: boolean) =>
    setForm((f) => ({ ...f, allowedActions: on ? [...new Set([...f.allowedActions, action])] : f.allowedActions.filter((a) => a !== action) }));
  const ordered = [...options.actions].sort((a, b) => {
    const rank = (x: string) => (options.defaults.includes(x) ? 0 : options.destructive.includes(x) ? 2 : 1);
    return rank(a) - rank(b) || a.localeCompare(b);
  });
  return (
    <div className="rounded-md border border-border bg-muted/30 p-3 flex flex-col gap-3">
      <p className="text-xs text-muted-foreground">
        Each signed delivery starts a conversation with the chat assistant (same tools as the{" "}
        <Link href="/chat" className="text-blue-400 hover:underline">Chat</Link> page), with the event&apos;s type, headers and
        payload as the message. Nobody is asked anything: actions that would wait for Approve run automatically when they&apos;re
        allowed below, and the rest come back to the assistant as errors. The conversation shows on the Chat page of the
        account it runs as; tasks it creates are labelled <code className="bg-muted px-1 rounded">webhook</code>.
      </p>
      <div>
        <Label htmlFor="wh-instructions">Instructions <span className="text-muted-foreground font-normal">(optional)</span></Label>
        <Textarea
          id="wh-instructions"
          rows={4}
          value={form.assistantInstructions}
          onChange={(e) => setForm((f) => ({ ...f, assistantInstructions: e.target.value }))}
          placeholder="e.g. For Sentry errors in logs-saas, create a fix task and start it. Ignore warnings."
          className="mt-1 text-sm"
        />
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div>
          <Label htmlFor="wh-run-as">Runs as</Label>
          <select
            id="wh-run-as"
            value={form.runAsUserId}
            onChange={(e) => setForm((f) => ({ ...f, runAsUserId: e.target.value }))}
            className="mt-1 h-9 w-full rounded-md border border-input bg-background px-2 text-sm"
          >
            <option value="">The webhook&apos;s owner</option>
            {users.map((u) => (
              <option key={u.id} value={u.id}>{u.name ? `${u.name} (${u.email})` : u.email}{u.current ? " — you" : ""}</option>
            ))}
          </select>
        </div>
        <div>
          <Label htmlFor="wh-max-tasks">Max tasks per event</Label>
          <Input
            id="wh-max-tasks"
            type="number"
            min={0}
            max={100}
            value={form.maxTasksPerEvent}
            onChange={(e) => setForm((f) => ({ ...f, maxTasksPerEvent: Math.max(0, Math.min(100, Math.floor(Number(e.target.value) || 0))) }))}
            className="mt-1"
          />
        </div>
        <div>
          <Label htmlFor="wh-rate">Deliveries per hour</Label>
          <Input
            id="wh-rate"
            type="number"
            min={1}
            max={1000}
            value={form.rateLimitPerHour}
            onChange={(e) => setForm((f) => ({ ...f, rateLimitPerHour: Math.max(1, Math.min(1000, Math.floor(Number(e.target.value) || 1))) }))}
            className="mt-1"
          />
        </div>
      </div>
      <div>
        <Label>Allowed actions</Label>
        <p className="text-xs text-muted-foreground mt-0.5 mb-2">Read tools (list, get, search) are always allowed. Destructive actions are off unless you tick them.</p>
        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-1">
          {ordered.map((action) => {
            const destructive = options.destructive.includes(action);
            return (
              <label key={action} className="flex items-center gap-2 text-xs cursor-pointer">
                <input
                  type="checkbox"
                  checked={form.allowedActions.includes(action)}
                  onChange={(e) => toggle(action, e.target.checked)}
                  className="size-3.5 accent-primary"
                />
                <span className={`font-mono ${destructive ? "text-destructive" : ""}`}>{action}</span>
                {destructive && <span className="text-[10px] text-destructive">destructive</span>}
              </label>
            );
          })}
        </div>
      </div>
    </div>
  );
}

export default function WebhooksPage() {
  const [webhooks, setWebhooks] = useState<Webhook[]>([]);
  const [loading, setLoading] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<FormState>(emptyForm());
  const [saving, setSaving] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [templateOpen, setTemplateOpen] = useState(false);
  const [actionOptions, setActionOptions] = useState<ActionOptions>(FALLBACK_ACTION_OPTIONS);
  const [users, setUsers] = useState<AppUser[]>([]);
  // Read from the list so a regenerated URL shows up after the reload.
  const editingPublicId = editingId ? webhooks.find((w) => w.id === editingId)?.publicId : undefined;

  const load = useCallback(async () => {
    try {
      setWebhooks(await fetchJson<Webhook[]>("/api/webhooks"));
    } catch {
      toast.error("Failed to load webhooks");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetchJson<Webhook[]>("/api/webhooks")
      .then((data) => { if (!cancelled) setWebhooks(data); })
      .catch(() => { if (!cancelled) toast.error("Failed to load webhooks"); })
      .finally(() => { if (!cancelled) setLoading(false); });
    // Assistant-mode choices; the users list needs sign-in (empty while it's off).
    fetchJson<ActionOptions>("/api/webhooks/options").then((o) => { if (!cancelled) setActionOptions(o); }).catch(() => {});
    fetchJson<AppUser[]>("/api/auth/users").then((u) => { if (!cancelled && Array.isArray(u)) setUsers(u); }).catch(() => {});
    return () => { cancelled = true; };
  }, []);

  function openCreate() {
    setEditingId(null);
    setForm({ ...emptyForm(), allowedActions: [...actionOptions.defaults], maxTasksPerEvent: actionOptions.defaultMaxTasksPerEvent, rateLimitPerHour: actionOptions.defaultRateLimitPerHour });
    setShowForm(true);
    setTemplateOpen(false);
  }

  function openEdit(webhook: Webhook) {
    setEditingId(webhook.id);
    setForm({
      name: webhook.name,
      secretToken: "",
      secretHeader: webhook.secretHeader,
      taskTitle: webhook.taskTitle,
      taskDescription: webhook.taskDescription,
      taskContext: webhook.taskContext ?? "",
      repoUrl: webhook.repoUrl ?? "",
      repoBranch: webhook.repoBranch ?? "",
      mode: webhook.mode === "pr_review" || webhook.mode === "assistant" ? webhook.mode : "task",
      reviewOnUpdate: webhook.reviewOnUpdate !== false,
      assistantInstructions: webhook.assistantInstructions ?? "",
      runAsUserId: webhook.runAsUserId ?? "",
      allowedActions: [...(webhook.effectiveAllowedActions ?? actionOptions.defaults)],
      maxTasksPerEvent: webhook.maxTasksPerEvent ?? actionOptions.defaultMaxTasksPerEvent,
      rateLimitPerHour: webhook.rateLimitPerHour ?? actionOptions.defaultRateLimitPerHour,
      isEnabled: webhook.isEnabled,
    });
    setShowForm(true);
    setTemplateOpen(false);
  }

  function closeForm() {
    setShowForm(false);
    setEditingId(null);
    setTemplateOpen(false);
  }

  function applyTemplate(template: Template) {
    setForm((f) => ({
      ...f,
      ...template.fields,
      ...(template.secretHeader ? { secretHeader: template.secretHeader } : {}),
    }));
    setTemplateOpen(false);
    toast.success(`Template "${template.label}" applied`);
  }

  async function patchWebhook(id: string, body: Record<string, unknown>): Promise<Webhook | null> {
    const res = await fetch(`/api/webhooks/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({})) as { error?: string };
      toast.error(err.error ?? "Failed to update");
      return null;
    }
    return res.json() as Promise<Webhook>;
  }

  async function handleRetireLegacy(webhook: Webhook) {
    if (!confirm(`Stop accepting the old URL ending in /${webhook.legacySlug}? Integrations still calling it will get 404.`)) return;
    if (await patchWebhook(webhook.id, { retireLegacySlug: true })) {
      toast.success("Old URL retired");
      await load();
    }
  }

  async function handleRegenerateUrl() {
    if (!editingId) return;
    if (!confirm("Generate a new trigger URL? The current URL stops working immediately.")) return;
    if (await patchWebhook(editingId, { regeneratePublicId: true })) {
      toast.success("New trigger URL generated");
      await load();
    }
  }

  async function handleSave() {
    if (!form.name.trim()) {
      toast.error("Name is required");
      return;
    }
    if (form.mode === "task" && (!form.taskTitle.trim() || !form.taskDescription.trim())) {
      toast.error("Task Title and Task Description are required");
      return;
    }
    if (!editingId && !form.secretToken.trim()) {
      toast.error("Secret token is required");
      return;
    }

    setSaving(true);
    try {
      const payload: Record<string, unknown> = {
        name: form.name.trim(),
        secretHeader: form.secretHeader.trim() || "X-Webhook-Secret",
        taskTitle: form.taskTitle.trim(),
        taskDescription: form.taskDescription.trim(),
        taskContext: form.taskContext.trim() || null,
        repoUrl: form.repoUrl.trim() || null,
        repoBranch: form.repoBranch.trim() || null,
        mode: form.mode,
        reviewOnUpdate: form.reviewOnUpdate,
        isEnabled: form.isEnabled,
      };
      if (form.mode === "assistant") {
        Object.assign(payload, {
          assistantInstructions: form.assistantInstructions.trim() || null,
          runAsUserId: form.runAsUserId || null,
          allowedActions: form.allowedActions,
          maxTasksPerEvent: form.maxTasksPerEvent,
          rateLimitPerHour: form.rateLimitPerHour,
        });
      }
      if (!editingId) payload.secretToken = form.secretToken.trim();
      else if (form.secretToken.trim()) payload.secretToken = form.secretToken.trim();

      const res = await fetch(
        editingId ? `/api/webhooks/${editingId}` : "/api/webhooks",
        {
          method: editingId ? "PATCH" : "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        }
      );

      if (!res.ok) {
        const err = await res.json().catch(() => ({})) as { error?: string };
        toast.error(err.error ?? `Failed to save (${res.status} ${res.statusText})`);
        return;
      }

      toast.success(editingId ? "Webhook updated" : "Webhook created");
      closeForm();
      await load();
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete(id: string) {
    setDeletingId(id);
    try {
      const res = await fetch(`/api/webhooks/${id}`, { method: "DELETE" });
      if (!res.ok) { toast.error("Failed to delete"); return; }
      toast.success("Webhook deleted");
      await load();
    } finally {
      setDeletingId(null);
    }
  }

  async function handleToggle(webhook: Webhook) {
    if (await patchWebhook(webhook.id, { isEnabled: !webhook.isEnabled })) await load();
  }

  return (
    <div className="w-full flex flex-col gap-4">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold">Webhooks</h1>
          <p className="text-sm text-muted-foreground mt-0.5">
            Configure HTTP endpoints that trigger tasks — or hand the event to the assistant — when called by external services.
          </p>
        </div>
        {!showForm && (
          <Button size="sm" onClick={openCreate}>
            <Plus className="size-4 mr-1.5" />
            New Webhook
          </Button>
        )}
      </div>

      {showForm && (
        <Card>
          <CardHeader className="pb-3">
            <div className="flex items-center justify-between">
              <CardTitle className="text-base">{editingId ? "Edit Webhook" : "New Webhook"}</CardTitle>
              <div className="flex items-center gap-2">
                <div className="relative">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setTemplateOpen((o) => !o)}
                    className="text-xs"
                  >
                    Load template
                    <ChevronDown className={`size-3.5 ml-1 transition-transform ${templateOpen ? "rotate-180" : ""}`} />
                  </Button>
                  {templateOpen && (
                    <div className="absolute right-0 top-full mt-1 z-10 w-72 rounded-md border border-border bg-background shadow-md">
                      {TEMPLATES.map((t) => (
                        <button
                          key={t.label}
                          type="button"
                          onClick={() => applyTemplate(t)}
                          className="w-full text-left px-3 py-2 text-sm hover:bg-muted transition-colors first:rounded-t-md last:rounded-b-md"
                        >
                          {t.label}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                <Button variant="ghost" size="icon" onClick={closeForm}><X className="size-4" /></Button>
              </div>
            </div>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label htmlFor="wh-name">Name</Label>
                <Input id="wh-name" value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} placeholder="My Webhook" className="mt-1" />
              </div>
              <div className="min-w-0">
                <Label>Trigger URL</Label>
                {editingPublicId ? (
                  <div className="mt-1 flex items-center gap-2 min-h-9">
                    <div className="min-w-0 flex-1"><TriggerUrl id={editingPublicId} /></div>
                    <Button type="button" variant="outline" size="sm" className="text-xs h-7 px-2 shrink-0" onClick={handleRegenerateUrl} title="Replace the URL, e.g. if it leaked">
                      <RefreshCw className="size-3 mr-1" />
                      New URL
                    </Button>
                  </div>
                ) : (
                  <p className="mt-1 text-xs text-muted-foreground min-h-9 flex items-center">
                    A unique, unguessable URL is generated when you save.
                  </p>
                )}
              </div>
            </div>

            <div className="flex flex-col gap-2">
              <Label>What it does</Label>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                {([
                  { value: "task", title: "Create a task", hint: "Every call creates a task from the templates below." },
                  { value: "pr_review", title: "Review pull requests", hint: "GitHub, GitLab and Bitbucket PR events queue a review that's posted back on the PR." },
                  { value: "assistant", title: "Ask the assistant", hint: "The event goes to the chat assistant, which decides what to do: write and start tasks, fan out over repos." },
                ] as const).map((opt) => (
                  <label
                    key={opt.value}
                    className={`flex items-start gap-2 rounded-md border p-3 cursor-pointer transition-colors ${form.mode === opt.value ? "border-primary bg-primary/5" : "border-border hover:bg-muted/50"}`}
                  >
                    <input
                      type="radio"
                      name="wh-mode"
                      className="mt-0.5 accent-primary"
                      checked={form.mode === opt.value}
                      onChange={() => setForm((f) => ({ ...f, mode: opt.value }))}
                    />
                    <span className="flex flex-col gap-0.5">
                      <span className="text-sm font-medium">{opt.title}</span>
                      <span className="text-xs text-muted-foreground">{opt.hint}</span>
                    </span>
                  </label>
                ))}
              </div>
            </div>

            {form.mode === "assistant" && (
              <AssistantSettings form={form} setForm={setForm} options={actionOptions} users={users} />
            )}

            {form.mode === "pr_review" && (
              <div className="rounded-md border border-border bg-muted/30 p-3 flex flex-col gap-3 text-xs text-muted-foreground">
                <p>
                  New pull requests, and new commits pushed to them, queue a read-only review task on the PR&apos;s branch. When it
                  finishes, the review is posted as a comment on the pull request using the access token in{" "}
                  <Link href="/settings/git" className="text-blue-400 hover:underline">Settings → Git</Link>. Comments, merges,
                  edits and drafts are ignored. Private repos are cloned with the SSH keys of whoever created this webhook
                  (Settings → Account → SSH keys), or the token.
                </p>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  {PROVIDER_SETUP.map((p) => (
                    <div key={p.name}>
                      <p className="font-medium text-foreground mb-1">{p.name}</p>
                      <ol className="list-decimal pl-4 space-y-0.5">
                        {p.steps.map((step) => <li key={step}>{step}</li>)}
                      </ol>
                    </div>
                  ))}
                </div>
                <label className="flex items-center gap-2 cursor-pointer text-foreground">
                  <input
                    type="checkbox"
                    checked={form.reviewOnUpdate}
                    onChange={(e) => setForm((f) => ({ ...f, reviewOnUpdate: e.target.checked }))}
                    className="size-4 rounded border-2 border-muted-foreground accent-primary"
                  />
                  <span className="text-sm">Review again when new commits are pushed to an open pull request</span>
                </label>
              </div>
            )}

            <div className="grid grid-cols-2 gap-3">
              {form.mode === "assistant" ? (
                <div className="text-xs text-muted-foreground">
                  <Label>Signature</Label>
                  <p className="mt-1">
                    Deliveries must be signed: HMAC-SHA256 of the raw body with this secret, sent as{" "}
                    <code className="bg-muted px-1 rounded">X-Webhook-Signature: sha256=&lt;hex&gt;</code>. GitHub&apos;s{" "}
                    <code className="bg-muted px-1 rounded">X-Hub-Signature-256</code> and Sentry&apos;s signature work as is.
                  </p>
                </div>
              ) : (
              <div>
                <Label htmlFor="wh-secret-header">Secret Header</Label>
                <Input
                  id="wh-secret-header"
                  value={form.secretHeader}
                  onChange={(e) => setForm((f) => ({ ...f, secretHeader: e.target.value }))}
                  placeholder="X-Webhook-Secret"
                  className="mt-1 font-mono text-sm"
                />
                <p className="text-xs text-muted-foreground mt-1">
                  Header the caller sends the token in. GitLab&apos;s X-Gitlab-Token and signed deliveries
                  (X-Hub-Signature from GitHub and Bitbucket) are accepted too.
                </p>
              </div>
              )}
              <div>
                <Label htmlFor="wh-secret">Secret Token {editingId && <span className="text-muted-foreground font-normal">(blank = keep current)</span>}</Label>
                <div className="flex gap-2 mt-1">
                  <Input
                    id="wh-secret"
                    value={form.secretToken}
                    onChange={(e) => setForm((f) => ({ ...f, secretToken: e.target.value }))}
                    placeholder={editingId ? "Leave blank to keep existing" : ""}
                    className="font-mono text-sm"
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    title="Generate new token"
                    onClick={() => setForm((f) => ({ ...f, secretToken: crypto.randomUUID() }))}
                  >
                    <RefreshCw className="size-4" />
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    title="Copy token"
                    onClick={() => copyToClipboard(form.secretToken).then(() => toast.success("Token copied"), () => toast.error("Failed to copy to clipboard"))}
                    disabled={!form.secretToken}
                  >
                    <Copy className="size-4" />
                  </Button>
                </div>
              </div>
            </div>

            {form.mode !== "assistant" && (<>
            <div className="border-t border-border pt-4">
              <p className="text-xs text-muted-foreground mb-3">
                Task template: use <code className="bg-muted px-1 py-0.5 rounded">{"{{body.field.path}}"}</code> or <code className="bg-muted px-1 py-0.5 rounded">{"{{headers.header-name}}"}</code> to inject values from the incoming payload.
                {form.mode === "pr_review" && (
                  <>
                    {" "}For pull requests, <code className="bg-muted px-1 py-0.5 rounded">{"{{pr.number}}"}</code>, <code className="bg-muted px-1 py-0.5 rounded">{"{{pr.title}}"}</code>, <code className="bg-muted px-1 py-0.5 rounded">{"{{pr.url}}"}</code>, <code className="bg-muted px-1 py-0.5 rounded">{"{{pr.author}}"}</code>, <code className="bg-muted px-1 py-0.5 rounded">{"{{pr.sourceBranch}}"}</code> and <code className="bg-muted px-1 py-0.5 rounded">{"{{pr.targetBranch}}"}</code> work in every field.
                    Leave the title and description blank to build them from the pull request; the context is added to the review instructions.
                  </>
                )}
              </p>
              <div className="flex flex-col gap-3">
                <div>
                  <Label htmlFor="wh-title">Task Title {form.mode === "pr_review" && <span className="text-muted-foreground font-normal">(optional)</span>}</Label>
                  <Input id="wh-title" value={form.taskTitle} onChange={(e) => setForm((f) => ({ ...f, taskTitle: e.target.value }))} placeholder="Task title (supports template variables)" className="mt-1" />
                </div>
                <div>
                  <Label htmlFor="wh-desc">Task Description {form.mode === "pr_review" && <span className="text-muted-foreground font-normal">(optional)</span>}</Label>
                  <Textarea id="wh-desc" rows={5} value={form.taskDescription} onChange={(e) => setForm((f) => ({ ...f, taskDescription: e.target.value }))} placeholder="Describe what Claude should do. Use {{body.field}} to include payload values." className="mt-1 text-sm" />
                </div>
                <div>
                  <Label htmlFor="wh-ctx">Task Context <span className="text-muted-foreground font-normal">(optional)</span></Label>
                  <Textarea id="wh-ctx" rows={3} value={form.taskContext} onChange={(e) => setForm((f) => ({ ...f, taskContext: e.target.value }))} placeholder="Additional context or API endpoints Claude may need." className="mt-1 text-sm" />
                </div>
              </div>
            </div>

            <div className="border-t border-border pt-4">
              <p className="text-xs text-muted-foreground mb-3">
                {form.mode === "pr_review"
                  ? "Repo to clone (optional). Blank = the pull request's repository on its source branch: over SSH when there are SSH keys to use, else HTTPS."
                  : "Repo to clone (optional). Leave blank if the task doesn't need a repo. The alias is derived automatically from the URL."}
              </p>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="sm:col-span-2">
                  <Label htmlFor="wh-repo-url">Repo URL</Label>
                  <Input id="wh-repo-url" value={form.repoUrl} onChange={(e) => setForm((f) => ({ ...f, repoUrl: e.target.value }))} placeholder={form.mode === "pr_review" ? "Blank = from the pull request" : "https://... or {{body.repository.clone_url}}"} className="mt-1 font-mono text-xs" />
                </div>
                <div>
                  <Label htmlFor="wh-repo-branch">Branch <span className="text-muted-foreground font-normal">(optional)</span></Label>
                  <Input id="wh-repo-branch" value={form.repoBranch} onChange={(e) => setForm((f) => ({ ...f, repoBranch: e.target.value }))} placeholder={form.mode === "pr_review" ? "Blank = PR source branch" : "Blank = repo default"} className="mt-1 font-mono text-xs" />
                </div>
              </div>
            </div>
            </>)}

            <div className="flex items-center justify-between pt-1">
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={form.isEnabled}
                  onChange={(e) => setForm((f) => ({ ...f, isEnabled: e.target.checked }))}
                  className="size-4 rounded border-2 border-muted-foreground accent-primary"
                />
                <span className="text-sm">Enabled</span>
              </label>
              <div className="flex gap-2">
                <Button variant="ghost" onClick={closeForm}>Cancel</Button>
                <Button onClick={handleSave} disabled={saving}>{saving ? "Saving..." : "Save Webhook"}</Button>
              </div>
            </div>
          </CardContent>
        </Card>
      )}

      {!showForm && (
        loading ? (
          <p className="text-sm text-muted-foreground">Loading...</p>
        ) : webhooks.length === 0 ? (
          <Card>
            <CardContent className="py-8 text-center text-sm text-muted-foreground">
              No webhooks configured yet. Click <strong>New Webhook</strong> to create one.
            </CardContent>
          </Card>
        ) : (
          <CardGrid align="start">
            {webhooks.map((webhook) => (
              <WebhookRow
                key={webhook.id}
                webhook={webhook}
                onEdit={openEdit}
                onDelete={handleDelete}
                onToggle={handleToggle}
                onRetireLegacy={handleRetireLegacy}
                deletingId={deletingId}
              />
            ))}
          </CardGrid>
        )
      )}
    </div>
  );
}
