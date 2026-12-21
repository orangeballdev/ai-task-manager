// The Calm Duet app shell's pure logic (src/components/shell/*): how a task reads in the
// sidebar's Recent list, which tasks "need you", the collapsed-sidebar preference, the
// mobile drawer's state machine, the page header for a route, the home prompt → assistant
// hand-off and the command palette's filtering. No I/O — unit-tested in
// src/lib/__tests__/shell.test.ts; the DB half is src/lib/shell-store.ts.
import { columnFor } from "./kanban-column";
import { parseFileReviews } from "./file-review";
import type { Task } from "./types";
import { normalizeEffort, type TaskEffort } from "./effort";

// ---------------------------------------------------------------------------------------
// Status words
// ---------------------------------------------------------------------------------------

/**
 * The colour a status word is drawn in (Calm Duet tokens): running = green, needs = orange,
 * blocked = red, review = violet ("finished, review it"), idle/scheduled/muted = grey.
 */
export type StatusTone = "running" | "needs" | "blocked" | "review" | "scheduled" | "idle" | "muted";

/** Tailwind class for each tone's text colour. */
export const STATUS_TONE_CLASS: Record<StatusTone, string> = {
  running: "text-status-ok",
  needs: "text-status-needs",
  blocked: "text-status-bad",
  review: "text-status-review",
  scheduled: "text-status-idle",
  idle: "text-status-idle",
  muted: "text-muted-foreground",
};

/** The fields of a task the shell needs (a subset of Task, so lean queries suffice). */
export interface ShellTaskInput {
  /** A TaskStatus; typed as string so raw DB rows fit. */
  status: string;
  reviewStatus: string | null;
  prUrl: string | null;
  prUrls: string | null;
  scheduledFor?: Date | string | null;
  isEnabled?: boolean;
  fileReviews?: string | null;
}

/** True when the task can't move without the user: awaiting a decision, or finished and unreviewed. */
export function needsUser(task: ShellTaskInput): boolean {
  if (task.status === "awaiting_approval") return true;
  return isUnreviewedInReview(task);
}

/**
 * In the In Review column with no review decision recorded yet. The worker puts finished
 * work In Review; a per-file decision (approve / request changes, `fileReviews`) means the
 * user has looked at it. Dragging to Done (reviewStatus "done") leaves the column.
 */
export function isUnreviewedInReview(task: ShellTaskInput): boolean {
  if (columnFor(task as unknown as Task) !== "in_review") return false;
  return Object.keys(parseFileReviews(task.fileReviews)).length === 0;
}

function formatScheduled(when: Date, now: Date): string {
  const sameDay = when.toDateString() === now.toDateString();
  const hh = String(when.getHours()).padStart(2, "0");
  const mm = String(when.getMinutes()).padStart(2, "0");
  if (sameDay) return `${hh}:${mm}`;
  return when.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

/**
 * The status word a Recent row (and the Inbox list) shows for a task, its colour, and
 * whether the row gets the blue "needs you" dot.
 */
export function recentRowStatus(task: ShellTaskInput, now: Date = new Date()): { label: string; tone: StatusTone; needsYou: boolean } {
  const needsYou = needsUser(task);
  switch (task.status) {
    case "awaiting_approval":
      return { label: "Needs you", tone: "needs", needsYou };
    case "running":
    case "installing_tools":
      return { label: "Running", tone: "running", needsYou };
    case "paused":
    case "throttled":
      return { label: "Paused", tone: "needs", needsYou };
    case "failed":
    case "timedout":
      return { label: "Failed", tone: "blocked", needsYou };
    case "killed":
      return { label: "Stopped", tone: "muted", needsYou };
    case "pending": {
      if (task.isEnabled === false) return { label: "Backlog", tone: "idle", needsYou };
      const when = task.scheduledFor ? new Date(task.scheduledFor) : null;
      if (when && !Number.isNaN(when.getTime()) && when.getTime() > now.getTime()) {
        return { label: `Scheduled ${formatScheduled(when, now)}`, tone: "scheduled", needsYou };
      }
      return { label: "Queued", tone: "idle", needsYou };
    }
  }
  const col = columnFor(task as unknown as Task);
  if (col === "in_review") return { label: "In review", tone: "review", needsYou };
  if (col === "done") return { label: "Done", tone: "muted", needsYou };
  return { label: "Idle", tone: "idle", needsYou };
}

/** The second line of a Recent row: "<status> · <repo or workload>". */
export function recentRowContext(task: { repos?: { alias: string }[] | null; workload?: string | null }): string {
  const repos = task.repos ?? [];
  if (repos.length > 0) return repos.length > 1 ? `${repos[0].alias} +${repos.length - 1}` : repos[0].alias;
  return task.workload || "coding";
}

// ---------------------------------------------------------------------------------------
// What the shell shows (loaded by src/lib/shell-store.ts, refreshed via GET /api/shell)
// ---------------------------------------------------------------------------------------

export interface ShellTask {
  id: string;
  title: string;
  workload: string;
  status: string;
  statusLabel: string;
  tone: StatusTone;
  needsYou: boolean;
  context: string;
  /** The context is a repo alias (drawn in JetBrains Mono), not a workload id. */
  contextIsRepo: boolean;
  updatedAt: string;
}

export interface ShellWorkload {
  id: string;
  label: string;
  icon: string;
}

export interface ShellData {
  recent: ShellTask[];
  /**
   * Everything that needs the user: open Inbox items for the caller (src/lib/inbox-store.ts),
   * their pending chat actions included (chat_action items). The ⌘K palette's hint.
   */
  needsYouCount: number;
  /**
   * The caller's unread Inbox items — the Inbox nav badge (like an email client's unread
   * count; opened-but-undecided items stay in the Inbox without nagging). Always unfiltered.
   * Older servers leave it out (the badge then falls back to needsYouCount).
   */
  inboxUnread?: number;
  /**
   * The caller's assistant-chat actions waiting for Approve / Reject (loadChatApprovals() in
   * src/lib/assistant-store.ts) — the Assistant nav badge. Older servers leave it out.
   */
  chatApprovals?: { count: number; href: string };
  /**
   * The caller's chat conversations with a reply running right now (loadRunningChats() in
   * src/lib/assistant-store.ts): the shell says when one finishes while the user is elsewhere.
   * Older servers leave it out.
   */
  chatRunning?: { id: string; title: string }[];
  /** Tasks on the board (excluding recurring templates). */
  taskCount: number;
  /** Estimated spend since the 1st of this month: task runs + gateway + assistant chat. */
  monthSpend: number;
  workloads: ShellWorkload[];
  /** Agents for the sidebar's Agents section (loadShellAgents() in src/lib/agents-store.ts). */
  agents: ShellAgent[];
}

/** One agent row in the sidebar (rendered by src/components/shell/AgentsSection.tsx). */
export interface ShellAgent {
  id: string;
  name: string;
  href: string;
  /** Two-letter avatar text and its pastel colours. */
  initials: string;
  avatarBg: string;
  avatarFg: string;
  statusLabel: string;
  tone: StatusTone;
  /** After the status word: "reviewing PR #412", "next run in 3h". */
  detail?: string;
  needsYou: boolean;
  /** The derived status (deriveAgentStatus in src/lib/agents.ts). */
  state?: "working" | "idle" | "needs_you" | "blocked";
}

/**
 * Chat replies that were running at the last refresh and aren't any more, for the "finished"
 * notice — except the one open on the Chat page (`openConversationId`), which shows it itself.
 */
export function finishedChats(
  before: readonly { id: string; title: string }[] | undefined,
  after: readonly { id: string; title: string }[] | undefined,
  openConversationId: string | null = null,
): { id: string; title: string }[] {
  if (!before?.length || !after) return [];
  const still = new Set(after.map((c) => c.id));
  return before.filter((c) => !still.has(c.id) && c.id !== openConversationId);
}

/** How often the shell refreshes while a chat reply runs (to say when it's finished). */
export const CHAT_RUNNING_REFRESH_MS = 5_000;

/** Window event a page dispatches to make the sidebar refetch /api/shell at once (badge, agents). */
export const SHELL_REFRESH_EVENT = "ctm:shell-refresh";

// ---------------------------------------------------------------------------------------
// Relative time ("Edited 2 min ago")
// ---------------------------------------------------------------------------------------

export function timeAgo(date: Date | string, now: Date = new Date()): string {
  const d = typeof date === "string" ? new Date(date) : date;
  const s = Math.max(0, Math.round((now.getTime() - d.getTime()) / 1000));
  if (s < 45) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} hr ago`;
  const days = Math.round(h / 24);
  if (days < 30) return `${days} day${days === 1 ? "" : "s"} ago`;
  const months = Math.round(days / 30);
  if (months < 12) return `${months} mo ago`;
  const years = Math.round(days / 365);
  return `${years} yr${years === 1 ? "" : "s"} ago`;
}

// ---------------------------------------------------------------------------------------
// Collapsed sidebar preference (localStorage)
// ---------------------------------------------------------------------------------------

export const SIDEBAR_COLLAPSED_KEY = "ctm-sidebar-collapsed";

type StorageLike = Pick<Storage, "getItem" | "setItem">;

/** Whether the user collapsed the sidebar last time. Storage that throws (private mode) → expanded. */
export function readSidebarCollapsed(storage: StorageLike | null | undefined): boolean {
  try {
    return storage?.getItem(SIDEBAR_COLLAPSED_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeSidebarCollapsed(storage: StorageLike | null | undefined, collapsed: boolean): void {
  try {
    storage?.setItem(SIDEBAR_COLLAPSED_KEY, collapsed ? "1" : "0");
  } catch {
    // Storage blocked: the toggle still works for this page view.
  }
}

/**
 * Inline script for the root layout's <head>: applies the remembered collapsed state to
 * <html data-sidebar> before first paint, so a collapsed sidebar never flashes open.
 */
export const SIDEBAR_BOOT_SCRIPT = `try{if(localStorage.getItem(${JSON.stringify(SIDEBAR_COLLAPSED_KEY)})==="1")document.documentElement.dataset.sidebar="collapsed"}catch(e){}`;

// ---------------------------------------------------------------------------------------
// Responsive drawer (below 900px the rail and sidebar become one drawer)
// ---------------------------------------------------------------------------------------

export const DRAWER_BREAKPOINT = 900;

export function isDrawerViewport(width: number): boolean {
  return width < DRAWER_BREAKPOINT;
}

export interface ShellLayoutState {
  /** Desktop: sidebar hidden, icon rail only (persisted). */
  collapsed: boolean;
  /** Mobile: drawer open (never persisted). */
  drawerOpen: boolean;
}

export type ShellAction =
  /** The rail's panel toggle: collapses/expands on desktop, closes the drawer on mobile. */
  | { type: "toggle-sidebar"; width: number }
  /** The page header's menu button (mobile only). */
  /** Restoring the remembered preference on load. */
  | { type: "set-collapsed"; collapsed: boolean }
  | { type: "toggle-drawer" }
  | { type: "close-drawer" }
  | { type: "escape" }
  /** A route change: a link in the drawer was followed. */
  | { type: "navigate" }
  /** The window grew past the breakpoint: the drawer has no meaning there. */
  | { type: "resize"; width: number };

export function shellReducer(state: ShellLayoutState, action: ShellAction): ShellLayoutState {
  switch (action.type) {
    case "toggle-sidebar":
      if (isDrawerViewport(action.width)) return { ...state, drawerOpen: !state.drawerOpen };
      return { ...state, collapsed: !state.collapsed };
    case "set-collapsed":
      return state.collapsed === action.collapsed ? state : { ...state, collapsed: action.collapsed };
    case "toggle-drawer":
      return { ...state, drawerOpen: !state.drawerOpen };
    case "close-drawer":
    case "escape":
    case "navigate":
      return state.drawerOpen ? { ...state, drawerOpen: false } : state;
    case "resize":
      return state.drawerOpen && !isDrawerViewport(action.width) ? { ...state, drawerOpen: false } : state;
  }
}

// ---------------------------------------------------------------------------------------
// Page header: icon + title for the current route
// ---------------------------------------------------------------------------------------

/** Icon keys the shell maps to lucide icons (src/components/shell/icons.tsx). */
export type ShellIcon =
  | "home" | "inbox" | "tasks" | "board" | "new" | "chat" | "files" | "skills" | "repos" | "connectors"
  | "settings" | "analytics" | "teams" | "webhooks" | "suggestions" | "docs" | "task" | "agents";

const PAGE_META: { prefix: string; title: string; icon: ShellIcon; exact?: boolean }[] = [
  { prefix: "/home", title: "New", icon: "new" },
  { prefix: "/inbox", title: "Inbox", icon: "inbox" },
  { prefix: "/tasks/kanban", title: "Tasks", icon: "board" },
  { prefix: "/tasks/new", title: "New task", icon: "new" },
  { prefix: "/tasks", title: "Tasks", icon: "tasks", exact: true },
  { prefix: "/tasks/", title: "Task", icon: "task" },
  { prefix: "/chat", title: "Assistant", icon: "chat" },
  { prefix: "/files", title: "Files", icon: "files" },
  { prefix: "/skills/voice", title: "Voice", icon: "skills" },
  { prefix: "/skills", title: "Skills & Voice", icon: "skills" },
  { prefix: "/repositories", title: "Repositories", icon: "repos" },
  { prefix: "/settings/connectors", title: "Connectors & Vault", icon: "connectors" },
  { prefix: "/settings/approvals", title: "Rules & Permissions", icon: "settings" },
  { prefix: "/settings", title: "Settings", icon: "settings" },
  { prefix: "/analytics", title: "Analytics", icon: "analytics" },
  { prefix: "/teams", title: "Teams", icon: "teams" },
  { prefix: "/webhooks", title: "Webhooks", icon: "webhooks" },
  { prefix: "/suggested-tasks", title: "Suggested tasks", icon: "suggestions" },
  { prefix: "/suggestions", title: "Suggested rules", icon: "suggestions" },
  { prefix: "/docs", title: "Docs", icon: "docs" },
  { prefix: "/agents", title: "Agents", icon: "agents" },
];

export function pageMetaFor(pathname: string): { title: string; icon: ShellIcon } {
  const path = pathname.split(/[?#]/)[0].replace(/\/+$/, "") || "/";
  for (const m of PAGE_META) {
    if (m.exact ? path === m.prefix : path === m.prefix || path.startsWith(m.prefix.endsWith("/") ? m.prefix : `${m.prefix}/`)) {
      return { title: m.title, icon: m.icon };
    }
  }
  return { title: "Task Manager", icon: "home" };
}

// ---------------------------------------------------------------------------------------
// App frame: the shell fills exactly the viewport
// ---------------------------------------------------------------------------------------

/**
 * Pages whose content fills the area under the page header instead of scrolling (the chat:
 * its conversation scrolls in its own panel, the reply box stays pinned at the bottom).
 */
export function fillsViewport(pathname: string): boolean {
  return pathname === "/chat" || pathname.startsWith("/chat/");
}

/**
 * The shell's layout classes. The shell is exactly the viewport (html/body are `height:100%`
 * and don't scroll — `html.app-frame` in globals.css); the rail and the sidebar stretch to its
 * full height; only the content column scrolls (page header sticky inside it, footer after
 * the page). A fill page's <main> takes the remaining height and never makes the column scroll.
 */
export function shellFrame(pathname: string): { shell: string; column: string; main: string } {
  return {
    shell: "shell flex h-full w-full overflow-hidden",
    column: "flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto overflow-x-hidden bg-background",
    main: fillsViewport(pathname)
      ? "flex min-h-0 flex-1 flex-col p-3 sm:p-6 lg:px-8"
      : "flex-[1_0_auto] p-3 sm:p-6 lg:px-8",
  };
}

/** Which rail / sidebar item is "on" for a route (and, for the board, its ?workload filter). */
export function activeNavKey(pathname: string, workload?: string | null): string | null {
  const path = pathname.replace(/\/+$/, "") || "/";
  if (path === "/home") return "new";
  if (path === "/inbox") return "inbox";
  if (path === "/tasks/kanban") return workload ? `workload:${workload}` : "tasks";
  if (path === "/tasks") return "tasks";
  if (path === "/chat") return "chat";
  if (path.startsWith("/suggested-tasks")) return "suggested-tasks";
  if (path.startsWith("/suggestions")) return "suggestions";
  if (path.startsWith("/files")) return "files";
  if (path.startsWith("/skills")) return "skills";
  if (path.startsWith("/repositories")) return "repos";
  if (path.startsWith("/settings/connectors")) return "connectors";
  if (path.startsWith("/settings")) return "settings";
  return null;
}

// ---------------------------------------------------------------------------------------
// Home prompt → assistant chat
// ---------------------------------------------------------------------------------------

export interface HomePrompt {
  text: string;
  workload?: string | null;
  repo?: string | null;
  /**
   * The composer's provider / model / effort pickers (the chat reply box's, ChatModelPicker).
   * Provider and model use the picker's values: "" or left out = automatic provider / the
   * connection's own model. Effort is a level; left out = the chat's default.
   */
  providerId?: string | null;
  model?: string | null;
  effort?: TaskEffort | null;
}

/** The pickers' part of a hand-off, as the chat composer's initial choice. */
export interface HomeModelChoice {
  providerId: string;
  model: string;
  effort: TaskEffort | null;
}

/**
 * The Home composer's chips on a fresh load or a new conversation: none. Chips are only what
 * the user added with "+ Repo or workload" for this prompt — never a default workload, the
 * last-used repo, a default team or anything remembered between page loads.
 */
export const INITIAL_COMPOSER: { readonly workload: string | null; readonly repo: string | null } = Object.freeze({ workload: null, repo: null });

/** The /chat URL the home hero submits to; the chat sends it as its first message. */
export function assistantHrefFor(prompt: HomePrompt): string {
  const params = new URLSearchParams();
  params.set("q", prompt.text.trim());
  if (prompt.workload) params.set("workload", prompt.workload);
  if (prompt.repo) params.set("repo", prompt.repo);
  // Only real choices go in the URL: automatic provider / default model are the chat's own defaults.
  if (prompt.providerId) params.set("provider", prompt.providerId);
  if (prompt.model) params.set("model", prompt.model);
  const effort = normalizeEffort(prompt.effort);
  if (effort) params.set("effort", effort);
  return `/chat?${params.toString()}`;
}

/** Reads the hand-off back out of /chat's query string (null when there's no prompt). */
export function homePromptFromParams(params: { get(name: string): string | null }): HomePrompt | null {
  const text = (params.get("q") ?? "").trim();
  if (!text) return null;
  return {
    text,
    workload: params.get("workload") || null,
    repo: params.get("repo") || null,
    ...homeModelChoice(params),
  };
}

/**
 * The provider / model / effort a hand-off carries, as the chat composer's starting choice:
 * "" for automatic provider / default model, and an effort only when it's a valid level.
 */
export function homeModelChoice(params: { get(name: string): string | null }): HomeModelChoice {
  return {
    providerId: (params.get("provider") ?? "").trim(),
    model: (params.get("model") ?? "").trim(),
    effort: normalizeEffort(params.get("effort")),
  };
}

/**
 * The first chat message built from the hero: the user's words, then the chosen chips as
 * plain context lines the assistant's create_tasks tool understands (workload id, repo URL).
 */
export function assistantMessageFor(prompt: HomePrompt, labels: { workload?: string | null; repo?: string | null } = {}): string {
  const lines = [prompt.text.trim()];
  const ctx: string[] = [];
  if (prompt.workload) ctx.push(`Workload: ${labels.workload ? `${labels.workload} (${prompt.workload})` : prompt.workload}`);
  if (prompt.repo) ctx.push(`Repository: ${labels.repo ? `${labels.repo} (${prompt.repo})` : prompt.repo}`);
  if (ctx.length) lines.push("", ...ctx, "", "Turn this into tasks on the board.");
  return lines.join("\n");
}

// ---------------------------------------------------------------------------------------
// Command palette
// ---------------------------------------------------------------------------------------

export interface PaletteItem {
  id: string;
  group: "Jump to" | "Recent tasks" | "Actions" | "Tasks";
  label: string;
  href: string;
  hint?: string;
  icon: ShellIcon | `workload:${string}`;
  /** Extra words matched by the filter (not shown). */
  keywords?: string;
}

/** Case-insensitive match on every whitespace-separated term, label first. */
export function filterPalette(items: PaletteItem[], query: string): PaletteItem[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return items;
  return items.filter((it) => {
    const hay = `${it.label} ${it.hint ?? ""} ${it.keywords ?? ""}`.toLowerCase();
    return terms.every((t) => hay.includes(t));
  });
}

/** Keyboard selection that wraps around. */
export function moveSelection(index: number, delta: number, count: number): number {
  if (count <= 0) return -1;
  if (index < 0) return delta > 0 ? 0 : count - 1;
  return (((index + delta) % count) + count) % count;
}

// ---------------------------------------------------------------------------------------
// Money
// ---------------------------------------------------------------------------------------

export function formatSpend(amount: number): string {
  return `$${(Math.round(amount * 100) / 100).toFixed(2)}`;
}

export function initialsOf(name: string | null | undefined, email?: string | null): string {
  const src = (name || email || "").trim();
  if (!src) return "?";
  const parts = src.split(/[\s@._-]+/).filter(Boolean);
  const letters = parts.length >= 2 ? parts[0][0] + parts[1][0] : src.slice(0, 2);
  return letters.toUpperCase();
}

// ---------------------------------------------------------------------------------------
// Command palette contents
// ---------------------------------------------------------------------------------------

export function buildPaletteItems(opts: {
  needsYouCount: number;
  recent: ShellTask[];
  workloads: ShellWorkload[];
  taskBoardEnabled: boolean;
  pendingProposals?: number;
  pendingSuggestions?: number;
  docsUrl: string;
}): PaletteItem[] {
  const tasksHref = opts.taskBoardEnabled ? "/tasks/kanban" : "/tasks";
  const jump: PaletteItem[] = [
    { id: "inbox", group: "Jump to", label: "Inbox", href: "/inbox", icon: "inbox", hint: opts.needsYouCount ? `${opts.needsYouCount} need you` : undefined },
    { id: "tasks", group: "Jump to", label: opts.taskBoardEnabled ? "Tasks board" : "Tasks", href: tasksHref, icon: "board", keywords: "kanban" },
    ...(opts.taskBoardEnabled ? [{ id: "task-list", group: "Jump to" as const, label: "Task list", href: "/tasks", icon: "tasks" as const }] : []),
    { id: "home", group: "Jump to", label: "Home", href: "/home", icon: "home", keywords: "new prompt" },
    { id: "chat", group: "Jump to", label: "Assistant chat", href: "/chat", icon: "chat", keywords: "assistant" },
    ...opts.workloads.map((w) => ({ id: `wl:${w.id}`, group: "Jump to" as const, label: `${w.label} tasks`, href: `/tasks/kanban?workload=${encodeURIComponent(w.id)}`, icon: `workload:${w.id}` as const, keywords: "workload" })),
    { id: "files", group: "Jump to", label: "Files", href: "/files", icon: "files" },
    { id: "skills", group: "Jump to", label: "Skills", href: "/skills", icon: "skills" },
    { id: "voice", group: "Jump to", label: "Voice", href: "/skills/voice", icon: "skills", keywords: "writing style tone onboarding" },
    { id: "repos", group: "Jump to", label: "Repositories", href: "/repositories", icon: "repos" },
    { id: "connectors", group: "Jump to", label: "Connectors & Vault", href: "/settings/connectors", icon: "connectors" },
    { id: "settings", group: "Jump to", label: "Settings", href: "/settings", icon: "settings" },
    { id: "provider-health", group: "Jump to", label: "Provider health", href: "/settings/ai/health", icon: "settings", keywords: "ai providers status rate limit usage quota unhealthy" },
    { id: "approvals", group: "Jump to", label: "Rules & Permissions", href: "/settings/approvals", icon: "settings", keywords: "approval rules permissions audit protected branch" },
    { id: "analytics", group: "Jump to", label: "Analytics", href: "/analytics", icon: "analytics", keywords: "cost spend" },
    { id: "agents", group: "Jump to", label: "Agents", href: "/agents", icon: "agents", keywords: "goal" },
    { id: "teams", group: "Jump to", label: "Teams", href: "/teams", icon: "teams" },
    { id: "webhooks", group: "Jump to", label: "Webhooks", href: "/webhooks", icon: "webhooks" },
    ...(opts.pendingProposals ? [{ id: "suggested-tasks", group: "Jump to" as const, label: "Suggested tasks", href: "/suggested-tasks", icon: "suggestions" as const, hint: String(opts.pendingProposals) }] : []),
    ...(opts.pendingSuggestions ? [{ id: "suggestions", group: "Jump to" as const, label: "Suggested rules", href: "/suggestions", icon: "suggestions" as const, hint: String(opts.pendingSuggestions) }] : []),
    { id: "docs", group: "Jump to", label: "Docs", href: opts.docsUrl, icon: "docs", keywords: "help guide" },
  ];
  const recent: PaletteItem[] = opts.recent.slice(0, 5).map((t) => ({
    id: `recent:${t.id}`,
    group: "Recent tasks",
    label: t.title,
    href: `/tasks/${t.id}`,
    hint: t.context,
    icon: `workload:${t.workload}`,
  }));
  const actions: PaletteItem[] = [
    { id: "new-task", group: "Actions", label: "New task", href: "/tasks/new", icon: "new", hint: "N", keywords: "create" },
    { id: "new-prompt", group: "Actions", label: "Ask the assistant to plan work", href: "/home", icon: "chat", keywords: "prompt goal" },
    { id: "new-chat", group: "Actions", label: "New chat", href: "/chat", icon: "chat" },
  ];
  return [...jump, ...recent, ...actions];
}
