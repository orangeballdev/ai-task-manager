// Pure half of browsing the Files section from MCP (list_files, search_files, get_file_info,
// read_file, list_agent_tools): path parsing, paging, and shaping File rows and Agent tools
// entries into the entries the tools return. The DB/disk half is files-browse-store.ts.
//
// Paths are the ones the Files browser shows: "Task outputs/<task>/v1/…", "Agent tools/<name>",
// "Agent tools/Library/<name>" and the user's own "<folder>/…". Task output folders are root
// rows in the DB, shown inside the virtual "Task outputs" folder. Never exposes a File row's
// diskPath or blob; the only absolute paths are the ones agents are given (Library and
// approved downloaded files), which the UI shows too.
import { AGENT_TOOLS_FOLDER_ID, LIBRARY_FOLDER_ID, TASK_OUTPUTS_FOLDER_ID } from "@/lib/file-tree";
import type { AgentToolEntry } from "@/lib/agent-tool-entries";

export const TASK_OUTPUTS_NAME = "Task outputs";
export const AGENT_TOOLS_NAME = "Agent tools";
export const LIBRARY_NAME = "Library";

export const DEFAULT_LIST_LIMIT = 200;
export const MAX_LIST_LIMIT = 1000;
/** A recursive listing stops walking after this many entries (and says it was truncated). */
export const MAX_RECURSIVE_ENTRIES = 5000;
export const DEFAULT_SEARCH_LIMIT = 50;
export const MAX_SEARCH_LIMIT = 500;

/** One entry in list_files / search_files results. */
export interface FilesEntry {
  id: string;
  name: string;
  path: string;
  type: "file" | "folder";
  size: number | null;
  mimeType: string | null;
  modifiedAt: string | null;
  protected: boolean;
  /** The task it came from (task output folders and their files, agent-saved Library files, requested packages). */
  taskId?: string;
  taskTitle?: string;
  /** A task output folder whose task was deleted. */
  taskDeleted?: true;
  /** Agent tools entries: library | package | component, plus their install status. */
  agentTool?: { kind: string; kindLabel: string; status: string; detail?: string };
}

/**
 * The parts of a Files path: trims, drops a leading "/" or the "files/" prefix that "Copy
 * relative path" produces, and empty segments. "" (or "/") is the top level.
 */
export function splitFilesPath(raw: string | null | undefined): string[] {
  let s = (raw ?? "").trim().replace(/\\/g, "/");
  s = s.replace(/^\/+/, "");
  if (/^files(\/|$)/i.test(s)) s = s.slice(5);
  return s.split("/").map((p) => p.trim()).filter((p) => p.length > 0 && p !== ".");
}

export function joinFilesPath(parent: string, name: string): string {
  return parent ? `${parent}/${name}` : name;
}

/** Same name, or the same ignoring case (only used when there's no exact match). */
export function pickByName<T extends { name: string }>(items: T[], name: string): { ok: true; item: T } | { ok: false; reason: "not_found" | "ambiguous"; matches: T[] } {
  const exact = items.filter((i) => i.name === name);
  if (exact.length === 1) return { ok: true, item: exact[0] };
  if (exact.length > 1) return { ok: false, reason: "ambiguous", matches: exact };
  const lower = name.toLowerCase();
  const loose = items.filter((i) => i.name.toLowerCase() === lower);
  if (loose.length === 1) return { ok: true, item: loose[0] };
  return { ok: false, reason: loose.length > 1 ? "ambiguous" : "not_found", matches: loose };
}

export interface Paging {
  limit: number;
  offset: number;
}

/** A page of `items`, with what the caller needs to ask for the next one. */
export function pageOf<T>(items: T[], { limit, offset }: Paging) {
  const page = items.slice(offset, offset + limit);
  const next = offset + page.length;
  return {
    total: items.length,
    offset,
    limit,
    count: page.length,
    ...(next < items.length && { nextOffset: next }),
    entries: page,
  };
}

function iso(d: Date | string | null | undefined): string | null {
  if (!d) return null;
  const date = d instanceof Date ? d : new Date(d);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** A File row as selected by the store (no content, blob or diskPath). */
export interface FileRowLike {
  id: string;
  name: string;
  isFolder: boolean;
  mimeType: string | null;
  size: number | null;
  taskId: string | null;
  task?: { id: string; title: string } | null;
  taskOutput: boolean;
  parentId: string | null;
  protected: boolean;
  updatedAt: Date | string;
}

/** Whether a root row belongs in Task outputs rather than the user's top level. */
export function isTaskOutputRoot(row: Pick<FileRowLike, "parentId" | "taskId" | "taskOutput">): boolean {
  return row.parentId === null && (row.taskId !== null || row.taskOutput);
}

export function fileRowEntry(row: FileRowLike, path: string): FilesEntry {
  const task = row.task ?? null;
  return {
    id: row.id,
    name: row.name,
    path,
    type: row.isFolder ? "folder" : "file",
    size: row.isFolder ? null : row.size,
    mimeType: row.isFolder ? null : row.mimeType,
    modifiedAt: iso(row.updatedAt),
    protected: row.protected,
    ...(task && { taskId: task.id, taskTitle: task.title }),
    ...(!task && row.taskId && { taskId: row.taskId }),
    ...(isTaskOutputRoot(row) && !row.taskId && { taskDeleted: true as const }),
  };
}

/** Where an Agent tools entry sits: Library files in the Library folder, the rest directly in Agent tools. */
export function agentToolEntryPath(entry: Pick<AgentToolEntry, "name" | "agentTool">): string {
  return entry.agentTool.kind === "library"
    ? `${AGENT_TOOLS_NAME}/${LIBRARY_NAME}/${entry.name}`
    : `${AGENT_TOOLS_NAME}/${entry.name}`;
}

export function agentToolFilesEntry(entry: AgentToolEntry): FilesEntry {
  return {
    id: entry.id,
    name: entry.name,
    path: agentToolEntryPath(entry),
    type: "file",
    size: entry.size,
    mimeType: entry.mimeType,
    modifiedAt: entry.updatedAt || null,
    protected: false,
    ...(entry.task && { taskId: entry.task.id, taskTitle: entry.task.title }),
    agentTool: {
      kind: entry.agentTool.kind,
      kindLabel: entry.agentTool.kindLabel,
      status: entry.agentTool.status,
      ...(entry.agentTool.detail && { detail: entry.agentTool.detail }),
    },
  };
}

function virtualFolder(id: string, name: string, path: string): FilesEntry {
  return { id, name, path, type: "folder", size: null, mimeType: null, modifiedAt: null, protected: false };
}

/** The top level's two virtual folders, as the browser shows them. */
export function rootVirtualEntries(): FilesEntry[] {
  return [
    virtualFolder(AGENT_TOOLS_FOLDER_ID, AGENT_TOOLS_NAME, AGENT_TOOLS_NAME),
    virtualFolder(TASK_OUTPUTS_FOLDER_ID, TASK_OUTPUTS_NAME, TASK_OUTPUTS_NAME),
  ];
}

export function libraryFolderEntry(): FilesEntry {
  return virtualFolder(LIBRARY_FOLDER_ID, LIBRARY_NAME, `${AGENT_TOOLS_NAME}/${LIBRARY_NAME}`);
}

/**
 * The browse path of a File row from its chain of rows, top-level first and ending with the
 * row itself: a task output folder's subtree gets the "Task outputs/" prefix the browser shows.
 */
export function fileRowPath(chain: Pick<FileRowLike, "name" | "parentId" | "taskId" | "taskOutput">[]): string {
  const names = chain.map((r) => r.name);
  return (chain.length > 0 && isTaskOutputRoot(chain[0]) ? [TASK_OUTPUTS_NAME, ...names] : names).join("/");
}

/** A version number from a pip ("name==1.2.3") or npm ("name@1.2.3") spec, or null. */
export function versionFromSpec(kind: string, spec: string): string | null {
  if (kind === "pip") {
    const m = spec.match(/===?\s*([^\s,;]+)/);
    return m ? m[1] : null;
  }
  if (kind === "npm") {
    const at = spec.lastIndexOf("@");
    return at > 0 ? spec.slice(at + 1) || null : null;
  }
  return null;
}

/** One row of list_agent_tools. */
export function agentToolSummary(entry: AgentToolEntry, extra: { pluginLabel?: string | null; spec?: string | null }) {
  const t = entry.agentTool;
  const lines = t.description.split("\n");
  // The first line is the kind line ("FFmpeg · Video download", "Python package · …"); the rest is what it's for.
  const purpose = lines.slice(1).filter((l) => !l.startsWith("Asked for by: ")).join(" ").trim() || null;
  const version = t.kind === "component"
    ? (t.status === "installed" ? t.detail : null)
    : t.kind === "package" && t.subtype && extra.spec ? versionFromSpec(t.subtype, extra.spec) : null;
  const failed = t.status === "failed";
  return {
    id: entry.id,
    name: entry.name,
    kind: t.kind === "component" ? "plugin_download" : t.subtype === "file" ? "file" : `${t.subtype}_package`,
    kindLabel: t.kindLabel,
    ...(extra.pluginLabel && { plugin: extra.pluginLabel }),
    ...(t.kind === "package" && extra.spec && { spec: extra.spec }),
    version: version ?? null,
    size: entry.size,
    purpose,
    status: t.status,
    ...(failed && { reason: t.detail ?? "unknown error" }),
    ...(!failed && t.detail && t.status !== "installed" && { detail: t.detail }),
    ...(entry.task && { requestedByTask: { id: entry.task.id, title: entry.task.title } }),
    ...(t.path && { agentPath: t.path }),
    downloadable: t.openable,
  };
}
