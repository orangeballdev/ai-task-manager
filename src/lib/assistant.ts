// The platform assistant — pure half.
//
// A Claude tool-calling chat that drives the app for the signed-in user: it lists and
// inspects repositories and tasks, and creates, edits, starts and cancels tasks, including
// one task per repository for requests like "rename CLAUDE.md to AGENTS.md on all my repos".
// Every tool runs through the services the UI and MCP use (src/lib/assistant-tools.ts wraps
// the MCP tool handlers, which call src/lib/task-actions.ts and src/lib/repo-service.ts), so
// it can't skip their validation. Bulk and destructive writes are not executed when the
// model calls them: they become a pending AssistantAction the user approves or rejects.
//
// This file holds everything that doesn't touch the DB or the network — the system prompt,
// the create_tasks fan-out, the confirmation policy, action summaries and history helpers —
// so it's unit-tested directly (src/lib/__tests__/assistant.test.ts). The loop is
// src/lib/assistant-runtime.ts, storage src/lib/assistant-store.ts.
import type Anthropic from "@anthropic-ai/sdk";
import { normalizeScope } from "./git-urls";

/** Same rule as deriveAlias() in src/lib/repos.ts (which loads the DB, so isn't imported here). */
function deriveAlias(url: string): string {
  return url.split(/[/:]/).pop()?.replace(/\.git$/, "") || "repo";
}

/** Cap on tasks one create_tasks call may create (matches update_task's bulk limit). */
export const MAX_BULK_TASKS = 100;

/** Cap on model → tool → model round trips in one user turn. */
export const MAX_TOOL_ITERATIONS = 12;

/** Tools that only read: run as soon as the model calls them. */
export const READ_TOOL_NAMES = [
  "list_repositories",
  "list_tasks",
  "get_task",
  "get_task_stats",
  "list_teams",
  "list_providers",
] as const;

/** Write tools reused from MCP as-is. create_tasks is the assistant's own (bulk) tool. */
export const WRITE_TOOL_NAMES = ["update_task", "start_task", "cancel_task"] as const;

export const CREATE_TASKS_TOOL = "create_tasks";

export type AssistantToolName = (typeof READ_TOOL_NAMES)[number] | (typeof WRITE_TOOL_NAMES)[number] | typeof CREATE_TASKS_TOOL;

export const ASSISTANT_SYSTEM_PROMPT = `You are the assistant built into AI Task Manager, a queue of tasks that AI agents run — mostly coding work against Git repositories. You act on the user's behalf with the tools you're given: look up repositories and tasks, answer questions about them, and create, edit, start and cancel tasks.

Working out what to do:
- Turn a natural-language request into concrete, well-configured tasks. Each task's description is the agent's instructions: specific, actionable, and self-contained (the agent sees nothing of this chat).
- When a request spans repositories ("on all my repos", "in every backend service"), call list_repositories first, decide which repos apply, then make ONE create_tasks call with a template and the repositories — never one call per repo. Use "all" only when the user really means every saved repository.
- In a template, {repo} is replaced by each repository's name and {repoUrl} by its URL, in the title, description and context.
- Leave out fields the user didn't ask for: saved repositories supply defaults (branch, after-completion mode, priority, model, team, budgets…) and an explicit value overrides them.
- Tasks are created in the backlog without running unless you pass autoStart: true — do that only when the user asks for them to run now.
- Look things up before answering questions about tasks or repositories (list_tasks, get_task, get_task_stats); cite task ids and titles.
- Ask a short clarifying question only when you genuinely can't tell what the user wants (e.g. which repository, when several fit and none is implied).

Confirmation:
- Creating more than one task, editing several tasks, and cancelling a task are not carried out when you call the tool: the result says "awaiting_confirmation" and the user sees an Approve / Reject card with the summary. Then tell the user briefly what you prepared and that it's waiting for their approval — don't claim it's done, and don't call the tool again for the same thing.
- When a later message says an action was approved, report what happened from the results it carries (created task ids, any failures). If it was rejected, acknowledge it and ask what to change.
- If a tool returns an error, read it: fix the arguments and retry when the fix is clear, otherwise explain the problem to the user.

Style: concise, plain markdown. Lead with the outcome.`;

// ---------------------------------------------------------------------------
// create_tasks fan-out
// ---------------------------------------------------------------------------

/** The saved-repo fields the fan-out needs. */
export interface FanOutRepo {
  url: string;
  alias: string;
}

export type Expansion =
  | { ok: true; tasks: Record<string, unknown>[]; fanOut: boolean }
  | { ok: false; message: string };

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function fill(value: unknown, repo: FanOutRepo): unknown {
  if (typeof value !== "string") return value;
  return value.replaceAll("{repo}", repo.alias).replaceAll("{repoUrl}", repo.url);
}

function looksLikeGitUrl(s: string): boolean {
  return /^(https?:\/\/|ssh:\/\/|git@)/.test(s.trim());
}

/**
 * Resolves the `repositories` argument against the saved repositories: "all" (every saved
 * repo), or a list of saved repo URLs (SSH/HTTPS forms match) / aliases (case-insensitive).
 * A Git URL that isn't saved is used as given, like MCP create_task allows; an unknown
 * alias is an error naming the saved ones. Duplicates are dropped.
 */
export function resolveRepositories(arg: unknown, saved: FanOutRepo[]): { ok: true; repos: FanOutRepo[] } | { ok: false; message: string } {
  if (arg === "all" || (Array.isArray(arg) && arg.length === 1 && arg[0] === "all")) {
    if (saved.length === 0) {
      return { ok: false, message: "There are no saved repositories. Add one on the Repositories page (or pass Git URLs)." };
    }
    return { ok: true, repos: saved.map((r) => ({ url: r.url, alias: r.alias })) };
  }
  if (!Array.isArray(arg) || arg.length === 0) {
    return { ok: false, message: "'repositories' must be \"all\" or a non-empty list of saved repository URLs or names." };
  }
  const out: FanOutRepo[] = [];
  const seen = new Set<string>();
  const unknown: string[] = [];
  for (const item of arg) {
    if (typeof item !== "string" || !item.trim()) {
      return { ok: false, message: "Each entry in 'repositories' must be a repository URL or name." };
    }
    const wanted = item.trim();
    const scope = normalizeScope(wanted);
    const match =
      saved.find((r) => r.url === wanted) ??
      saved.find((r) => normalizeScope(r.url) === scope) ??
      saved.find((r) => r.alias.toLowerCase() === wanted.toLowerCase());
    const repo = match ? { url: match.url, alias: match.alias } : looksLikeGitUrl(wanted) ? { url: wanted, alias: deriveAlias(wanted) } : null;
    if (!repo) {
      unknown.push(wanted);
      continue;
    }
    const key = normalizeScope(repo.url);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(repo);
  }
  if (unknown.length) {
    const names = saved.map((r) => r.alias).join(", ") || "none";
    return { ok: false, message: `Unknown repositor${unknown.length === 1 ? "y" : "ies"}: ${unknown.join(", ")}. Saved repositories: ${names}. Call list_repositories for their URLs.` };
  }
  return { ok: true, repos: out };
}

/**
 * Expands a create_tasks call into one MCP create_task argument object per task:
 * either `tasks` (explicit list) or `template` (+ optional `repositories` to fan out
 * across). With a fan-out, each repo gets its own task with `repos: [url]` and the
 * template's {repo}/{repoUrl} placeholders filled; a title without {repo} gets the repo
 * name appended so the tasks are told apart on the board.
 */
export function expandCreateTasks(args: Record<string, unknown>, saved: FanOutRepo[]): Expansion {
  const hasTasks = args.tasks !== undefined;
  const hasTemplate = args.template !== undefined;
  if (hasTasks === hasTemplate) {
    return { ok: false, message: "Pass exactly one of 'tasks' (a list of tasks) or 'template' (optionally with 'repositories' to fan out)." };
  }

  let tasks: Record<string, unknown>[];
  let fanOut = false;
  if (hasTasks) {
    if (args.repositories !== undefined) return { ok: false, message: "'repositories' only applies with 'template'." };
    if (!Array.isArray(args.tasks) || args.tasks.length === 0 || !args.tasks.every(isRecord)) {
      return { ok: false, message: "'tasks' must be a non-empty list of task objects." };
    }
    tasks = (args.tasks as Record<string, unknown>[]).map((t) => ({ ...t }));
  } else {
    if (!isRecord(args.template)) return { ok: false, message: "'template' must be a task object." };
    const template = args.template;
    if (args.repositories === undefined) {
      tasks = [{ ...template }];
    } else {
      if (template.repos !== undefined) {
        return { ok: false, message: "Don't set 'template.repos' together with 'repositories' — each fanned-out task gets its own repository." };
      }
      const resolved = resolveRepositories(args.repositories, saved);
      if (!resolved.ok) return resolved;
      fanOut = true;
      tasks = resolved.repos.map((repo) => {
        const t: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(template)) t[k] = fill(v, repo);
        const title = typeof template.title === "string" && template.title.trim() ? template.title : null;
        if (title && !title.includes("{repo}")) t.title = `${fill(title, repo)} (${repo.alias})`;
        t.repos = [repo.url];
        return t;
      });
    }
  }

  if (tasks.length > MAX_BULK_TASKS) {
    return { ok: false, message: `That's ${tasks.length} tasks; one create_tasks call can create at most ${MAX_BULK_TASKS}. Narrow the selection or split it.` };
  }
  for (const [i, t] of tasks.entries()) {
    if (typeof t.description !== "string" || !t.description.trim()) {
      return { ok: false, message: `Task ${i + 1} has no description — every task needs one.` };
    }
  }
  return { ok: true, tasks, fanOut };
}

// ---------------------------------------------------------------------------
// Confirmation policy and summaries
// ---------------------------------------------------------------------------

export interface ActionSummary {
  /** One line, e.g. "Create 12 tasks". */
  title: string;
  /** One line per affected item. */
  lines: string[];
  /** Cancels / stops something (vs. only adding or editing). */
  destructive: boolean;
  /** How many tasks it creates or touches. */
  count: number;
}

/**
 * Whether a write runs only after the user approves it: anything bulk (more than one task
 * created or edited) or destructive (cancel). A single create, edit or start runs at once.
 */
export function needsConfirmation(toolName: string, args: Record<string, unknown>, expandedCount = 1): boolean {
  if (toolName === CREATE_TASKS_TOOL) return expandedCount > 1;
  if (toolName === "cancel_task") return true;
  if (toolName === "update_task") return Array.isArray(args.ids) && args.ids.length > 1;
  return false;
}

function repoLabel(task: Record<string, unknown>): string {
  const repos = Array.isArray(task.repos) ? task.repos : [];
  const names = repos.map((r) => (typeof r === "string" ? deriveAlias(r) : isRecord(r) && typeof r.url === "string" ? deriveAlias(r.url) : "?"));
  return names.length ? ` — ${names.join(", ")}` : "";
}

function taskTitle(task: Record<string, unknown>): string {
  if (typeof task.title === "string" && task.title.trim()) return task.title.trim();
  const d = typeof task.description === "string" ? task.description.trim() : "";
  return d.length > 80 ? `${d.slice(0, 77)}…` : d;
}

/** What the user is asked to approve. */
export function summarizeAction(toolName: string, args: Record<string, unknown>, expanded?: Record<string, unknown>[]): ActionSummary {
  if (toolName === CREATE_TASKS_TOOL) {
    const tasks = expanded ?? [];
    const run = tasks.some((t) => t.autoStart === true);
    return {
      title: `Create ${tasks.length} task${tasks.length === 1 ? "" : "s"}${run ? " and queue them to run" : " in the backlog"}`,
      lines: tasks.map((t) => `${taskTitle(t)}${repoLabel(t)}`),
      destructive: false,
      count: tasks.length,
    };
  }
  if (toolName === "cancel_task") {
    return { title: "Cancel a task", lines: [`Task ${String(args.id)}${args.reason ? ` (reason: ${String(args.reason)})` : ""}`], destructive: true, count: 1 };
  }
  if (toolName === "update_task") {
    const ids = Array.isArray(args.ids) ? args.ids.map(String) : [String(args.id)];
    const fields = Object.keys(args).filter((k) => k !== "id" && k !== "ids");
    return {
      title: `Edit ${ids.length} task${ids.length === 1 ? "" : "s"}${fields.length ? `: ${fields.join(", ")}` : ""}`,
      lines: ids.map((id) => `Task ${id}`),
      destructive: false,
      count: ids.length,
    };
  }
  return { title: toolName, lines: [JSON.stringify(args)], destructive: false, count: 1 };
}

// ---------------------------------------------------------------------------
// History helpers
// ---------------------------------------------------------------------------

/**
 * Appends user content to the history, merging into a trailing user message (e.g. the
 * tool results of an interrupted turn) so roles keep alternating. Never edits earlier
 * blocks — the history stays append-only, which thinking-block replay requires.
 */
export function appendUserContent(
  history: Anthropic.MessageParam[],
  blocks: Anthropic.ContentBlockParam[],
): Anthropic.MessageParam[] {
  const last = history[history.length - 1];
  if (last && last.role === "user") {
    const prev: Anthropic.ContentBlockParam[] = typeof last.content === "string" ? [{ type: "text", text: last.content }] : [...last.content];
    return [...history.slice(0, -1), { role: "user", content: [...prev, ...blocks] }];
  }
  return [...history, { role: "user", content: blocks }];
}

/**
 * Drops a trailing assistant message whose tool_use blocks never got results (the turn
 * was cut off mid-loop), so the next request is valid. Everything else is kept as is.
 */
export function repairHistory(history: Anthropic.MessageParam[]): Anthropic.MessageParam[] {
  const last = history[history.length - 1];
  if (last && last.role === "assistant" && Array.isArray(last.content) && last.content.some((b) => b.type === "tool_use")) {
    return history.slice(0, -1);
  }
  return history;
}

/** A conversation title from the first user message. */
export function titleFromMessage(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  if (!oneLine) return "New conversation";
  return oneLine.length > 60 ? `${oneLine.slice(0, 57)}…` : oneLine;
}

/** The text of the note added to the history when the user decides on an action. */
export function decisionNote(actionId: string, summary: ActionSummary, decision: "approve" | "reject", result?: unknown): string {
  if (decision === "reject") {
    return `[The user rejected action ${actionId} ("${summary.title}"). Nothing was changed.]`;
  }
  return `[The user approved action ${actionId} ("${summary.title}"). It was executed; result:]\n${JSON.stringify(result)}`;
}

/** One message as the chat UI shows it (thinking and raw tool payloads left out). */
export interface DisplayMessage {
  role: "user" | "assistant";
  text: string;
  toolCalls?: { id: string; name: string; input: unknown }[];
  /** A decision note rather than something the user typed. */
  system?: boolean;
}

/** The conversation for display: user text, assistant text and the tools it called. */
export function transcriptForDisplay(history: Anthropic.MessageParam[]): DisplayMessage[] {
  const out: DisplayMessage[] = [];
  for (const m of history) {
    const blocks = typeof m.content === "string" ? [{ type: "text" as const, text: m.content }] : m.content;
    const text = blocks
      .filter((b): b is Anthropic.TextBlockParam => b.type === "text")
      .map((b) => b.text)
      .join("\n")
      .trim();
    if (m.role === "user") {
      if (!text) continue; // only tool results
      out.push({ role: "user", text, ...(text.startsWith("[The user ") && { system: true }) });
    } else {
      const toolCalls = blocks
        .filter((b): b is Anthropic.ToolUseBlockParam => b.type === "tool_use")
        .map((b) => ({ id: b.id, name: b.name, input: b.input }));
      if (!text && !toolCalls.length) continue;
      out.push({ role: "assistant", text, ...(toolCalls.length && { toolCalls }) });
    }
  }
  return out;
}

/** Prisma `where` for the conversations a caller may see: their own, or unowned ones while signed out. */
export function conversationOwnerFilter(userId: string | null): { createdByUserId: string | null } {
  return { createdByUserId: userId };
}
