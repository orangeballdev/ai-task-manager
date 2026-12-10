// The two top-level folders the Files browser shows at its root. Both are virtual — no File
// row stands behind them:
//  - "Task outputs" lists every task's output folder (File rows with a taskId and no parent),
//    which used to sit at the root next to the user's own files.
//  - "Agent tools" isn't backed by File rows: it lists the plugin downloads, the packages and
//    files approved from agents' tool requests (the worker's tools dir) and the reference files
//    and folders the user uploads there or agents save via .agent-tools-save.json (AgentToolFile,
//    src/lib/agent-tool-files.ts). They're served through the same /api/files endpoints as every
//    other file (list, get, download, relative-path, delete, bulk delete) under ids made by
//    agentToolEntryId(), so the browser treats them like normal files — see
//    src/lib/agent-tool-entries.ts.
// Nothing can be moved or created *into* either; uploads into Agent tools itself become new
// reference items (POST /api/files/upload?parentId=agent-tools). The user's own top-level files
// and folders stay at the root beside them.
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
 * The id the old "Agent tools → Library" folder had in the MCP Files tools. The Library was
 * merged into Agent tools, so this id now just means Agent tools (kept so old references work).
 */
export const LIBRARY_FOLDER_ID = "agent-tools-library";

export const VIRTUAL_FOLDER_REFUSAL = "Files can't be added to Task outputs or here. Upload into Agent tools itself, or pick another folder.";

// ── Agent tools entries ─────────────────────────────────────────────────────────────────

/** What an Agent tools entry is: a reference file/folder, an approved pip/npm package or file, or a plugin download. */
export type AgentToolEntryKind = "file" | "package" | "component";

const AGENT_TOOL_ID_PREFIX = `${AGENT_TOOLS_FOLDER_ID}:`;

/** base64url of a relative path inside a folder item, so ids never contain "/" (works in the browser too). */
function encodeRel(rel: string[]): string {
  let bin = "";
  for (const b of new TextEncoder().encode(rel.join("/"))) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeRel(s: string): string[] | null {
  if (!/^[A-Za-z0-9_-]+$/.test(s)) return null;
  try {
    const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
    const segs = new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))).split("/");
    return segs.every((x) => x && x !== "." && x !== "..") ? segs : null;
  } catch {
    return null;
  }
}

/**
 * The file id an Agent tools item gets in /api/files (e.g. `agent-tools:file:<id>`). `rel` names
 * something inside a folder item (`agent-tools:file:<id>:<base64url of "scripts/reels">`).
 */
export function agentToolEntryId(kind: AgentToolEntryKind, id: string, rel: string[] = []): string {
  return `${AGENT_TOOL_ID_PREFIX}${kind}:${id}${kind === "file" && rel.length ? `:${encodeRel(rel)}` : ""}`;
}

export interface AgentToolEntryRef {
  kind: AgentToolEntryKind;
  id: string;
  /** Path inside a folder item; [] for the item itself (and for packages/components). */
  rel: string[];
}

/** Parses an Agent tools id. `agent-tools:library:<id>` (the old Library's links) reads as a reference file. */
export function parseAgentToolEntryId(id: string | null | undefined): AgentToolEntryRef | null {
  if (!id || !id.startsWith(AGENT_TOOL_ID_PREFIX)) return null;
  const rest = id.slice(AGENT_TOOL_ID_PREFIX.length);
  const colon = rest.indexOf(":");
  if (colon <= 0) return null;
  let kind = rest.slice(0, colon);
  const inner = rest.slice(colon + 1);
  if (kind === "library") kind = "file";
  if (!inner || (kind !== "file" && kind !== "package" && kind !== "component")) return null;
  if (kind !== "file") return { kind, id: inner, rel: [] };
  const [itemId, relPart, extra] = inner.split(":");
  if (!itemId || extra !== undefined) return null;
  if (relPart === undefined) return { kind, id: itemId, rel: [] };
  const rel = decodeRel(relPart);
  return rel ? { kind, id: itemId, rel } : null;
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
  /** Reference files/folders the user can describe and scope (top-level items only). */
  editable?: boolean;
  /** Reference items: what it is and when to use it, and the workloads it's offered to (null = all). */
  meta?: { description: string; workloads: string[] | null; savedByTask: boolean } | null;
  /** Where it's managed. */
  manage: { href: string; label: string } | null;
}

export const AGENT_TOOL_BUSY_STATUSES: ReadonlySet<string> = new Set(["installing", "queued", "removing"]);

export const AGENT_TOOL_READ_ONLY = "Plugin downloads and approved packages are managed by the worker: they can't be renamed, edited, moved or protected. Remove it instead.";
export const AGENT_TOOL_FILE_LOCKED = "Files inside an Agent tools folder can't be changed one by one. Edit or remove the folder itself.";
export const AGENT_TOOL_NO_MOVE = "Agent tools items can't be moved or protected.";
