// The two top-level folders the Files browser shows at its root. Both are virtual — no File
// row stands behind them:
//  - "Task outputs" lists every task's output folder (File rows with a taskId and no parent),
//    which used to sit at the root next to the user's own files.
//  - "Agent tools" isn't backed by File rows: it lists the plugin downloads, the packages and
//    files approved from agents' tool requests (the worker's tools dir) and the Library files
//    (managed from Files → Agent tools → Library, including ones agents saved via .library-save.json). They're served
//    through the same /api/files endpoints as every other file (list, get, download,
//    relative-path, delete, bulk delete) under ids made by agentToolEntryId(), so the browser
//    treats them like normal files — see src/lib/agent-tool-entries.ts.
// Nothing can be moved, uploaded or created *into* either; the user's own top-level files and
// folders stay at the root beside them.
export const TASK_OUTPUTS_FOLDER_ID = "task-outputs";
export const AGENT_TOOLS_FOLDER_ID = "agent-tools";

export const VIRTUAL_FOLDERS = [
  { id: AGENT_TOOLS_FOLDER_ID, name: "Agent tools" },
  { id: TASK_OUTPUTS_FOLDER_ID, name: "Task outputs" },
] as const;

export function isVirtualFolderId(id: string | null | undefined): boolean {
  return id === TASK_OUTPUTS_FOLDER_ID || id === AGENT_TOOLS_FOLDER_ID;
}

/**
 * Agent tools → Library as a folder of its own. Only the MCP Files tools (list_files & co.)
 * show it: the browser lists Library files flat in Agent tools and manages them in a dialog.
 */
export const LIBRARY_FOLDER_ID = "agent-tools-library";

export const VIRTUAL_FOLDER_REFUSAL = "Files can't be added to Task outputs or Agent tools. Pick another folder.";

// ── Agent tools entries ─────────────────────────────────────────────────────────────────

/** What an Agent tools entry is: a Library file, an approved pip/npm package or file, or a plugin download. */
export type AgentToolEntryKind = "library" | "package" | "component";

const AGENT_TOOL_ID_PREFIX = `${AGENT_TOOLS_FOLDER_ID}:`;

/** The file id an Agent tools item gets in /api/files (e.g. `agent-tools:library:<id>`). */
export function agentToolEntryId(kind: AgentToolEntryKind, id: string): string {
  return `${AGENT_TOOL_ID_PREFIX}${kind}:${id}`;
}

export function parseAgentToolEntryId(id: string | null | undefined): { kind: AgentToolEntryKind; id: string } | null {
  if (!id || !id.startsWith(AGENT_TOOL_ID_PREFIX)) return null;
  const rest = id.slice(AGENT_TOOL_ID_PREFIX.length);
  const colon = rest.indexOf(":");
  if (colon <= 0) return null;
  const kind = rest.slice(0, colon);
  const inner = rest.slice(colon + 1);
  if (!inner || (kind !== "library" && kind !== "package" && kind !== "component")) return null;
  return { kind, id: inner };
}

export function isAgentToolEntryId(id: string | null | undefined): boolean {
  return parseAgentToolEntryId(id) !== null;
}

/** Extra details an Agent tools entry carries in /api/files responses (`agentTool`). */
export interface AgentToolInfo {
  kind: AgentToolEntryKind;
  /** pip/npm/file for packages; the component id for plugin downloads. */
  subtype: string | null;
  /** The list view's "Kind" column. */
  kindLabel: string;
  /** installed | system | installing | queued | removing | failed */
  status: string;
  /** Progress step or error. */
  detail: string | null;
  /** What it is and what it's for (tooltip / file page). */
  description: string;
  /** Absolute path agents use, for "Copy path"; null for things that aren't a single file. */
  path: string | null;
  /** A single file with bytes: opens, plays and downloads like any other file. */
  openable: boolean;
  removable: boolean;
  /** Where it's managed. */
  manage: { href: string; label: string } | null;
}

export const AGENT_TOOL_BUSY_STATUSES: ReadonlySet<string> = new Set(["installing", "queued", "removing"]);

export const AGENT_TOOL_READ_ONLY = "Agent tools can't be renamed, edited, moved or protected. Remove it instead.";
