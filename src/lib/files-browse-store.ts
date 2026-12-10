// DB/disk half of browsing the Files section from MCP (pure half: files-browse.ts). Reads the
// same data as GET /api/files and the /api/files/[id] endpoints — File rows, the two virtual
// folders and Files → Agent tools (listAgentToolEntries()) — and never writes anything except
// "last accessed" when a file is read.
import { prisma } from "@/lib/db";
import {
  AGENT_TOOLS_FOLDER_ID,
  LIBRARY_FOLDER_ID,
  TASK_OUTPUTS_FOLDER_ID,
  isAgentToolEntryId,
  parseAgentToolEntryId,
} from "@/lib/file-tree";
import { agentToolDiskFile, findAgentToolEntry, listAgentToolEntries, listAgentToolFolder, type AgentToolEntry } from "@/lib/agent-tool-entries";
import { parseAgentToolWorkloads } from "@/lib/agent-tool-files";
import { fileRefPath } from "@/lib/file-refs";
import { readDiskText, readFileRowText, type SavedReadResult } from "@/lib/download-links-runtime";
import { recordFileAccess, recordAgentToolFileAccess } from "@/lib/file-access";
import { contentTypeFor } from "@/lib/storage";
import {
  AGENT_TOOLS_NAME,
  MAX_RECURSIVE_ENTRIES,
  TASK_OUTPUTS_NAME,
  agentToolEntryPath,
  agentToolFilesEntry,
  fileRowEntry,
  fileRowPath,
  isTaskOutputRoot,
  joinFilesPath,
  pickByName,
  rootVirtualEntries,
  splitFilesPath,
  type FileRowLike,
  type FilesEntry,
} from "@/lib/files-browse";

const rowSelect = {
  id: true,
  name: true,
  isFolder: true,
  mimeType: true,
  size: true,
  taskId: true,
  task: { select: { id: true, title: true } },
  taskOutput: true,
  parentId: true,
  protected: true,
  createdAt: true,
  updatedAt: true,
  lastAccessedAt: true,
  lastAccessedBy: true,
} as const;

type Row = FileRowLike & { createdAt: Date; lastAccessedAt: Date | null; lastAccessedBy: string | null };

const TASK_OUTPUT_ROOTS = { parentId: null, OR: [{ taskId: { not: null } }, { taskOutput: true }] };
const USER_ROOTS = { parentId: null, taskId: null, taskOutput: false };
const ROW_ORDER = [{ isFolder: "desc" as const }, { name: "asc" as const }];

export type FilesTarget =
  | { kind: "root"; path: "" }
  | { kind: "task-outputs"; path: string }
  | { kind: "agent-tools"; path: string }
  | { kind: "row"; path: string; row: Row; chain: Row[] }
  | { kind: "agent-tool"; path: string; entry: AgentToolEntry };

export type Resolved<T> = { ok: true; value: T } | { ok: false; error: string };


function notFound(what: string): Resolved<never> {
  return { ok: false, error: `Nothing at ${what} in Files. Use list_files (top level by default) or search_files to find it.` };
}

/** A File row with its chain of ancestors (top level first, ending with the row). */
async function rowChain(id: string): Promise<Row[] | null> {
  const chain: Row[] = [];
  const seen = new Set<string>();
  let current: string | null = id;
  while (current) {
    if (seen.has(current) || seen.size > 64) break;
    seen.add(current);
    const row: Row | null = await prisma.file.findUnique({ where: { id: current }, select: rowSelect });
    if (!row) return chain.length ? chain.reverse() : null;
    chain.push(row);
    current = row.parentId;
  }
  return chain.reverse();
}

/** What an id or path names. `id` wins when both are given. */
export async function resolveFilesTarget(ref: { id?: string; path?: string }): Promise<Resolved<FilesTarget>> {
  const id = ref.id?.trim();
  if (id) {
    if (id === TASK_OUTPUTS_FOLDER_ID) return { ok: true, value: { kind: "task-outputs", path: TASK_OUTPUTS_NAME } };
    if (id === AGENT_TOOLS_FOLDER_ID) return { ok: true, value: { kind: "agent-tools", path: AGENT_TOOLS_NAME } };
    // The old Library's folder id: its files are directly in Agent tools now.
    if (id === LIBRARY_FOLDER_ID) return { ok: true, value: { kind: "agent-tools", path: AGENT_TOOLS_NAME } };
    if (parseAgentToolEntryId(id)) {
      const entry = await findAgentToolEntry(prisma, id);
      return entry ? { ok: true, value: { kind: "agent-tool", path: await agentToolPathOf(entry), entry } } : notFound(`id '${id}'`);
    }
    const chain = await rowChain(id);
    if (!chain || chain[chain.length - 1].id !== id) return notFound(`id '${id}'`);
    return { ok: true, value: { kind: "row", path: fileRowPath(chain), row: chain[chain.length - 1], chain } };
  }

  const parts = splitFilesPath(ref.path);
  if (parts.length === 0) return { ok: true, value: { kind: "root", path: "" } };
  const shown = `'${ref.path}'`;
  const [first, ...rest] = parts;
  const lower = first.toLowerCase();

  if (lower === AGENT_TOOLS_NAME.toLowerCase()) {
    if (rest.length === 0) return { ok: true, value: { kind: "agent-tools", path: AGENT_TOOLS_NAME } };
    const entries = await listAgentToolEntries(prisma);
    let segs = rest;
    // "Agent tools/Library/<name>" (the old Library's paths) still finds <name>, unless something is really called Library.
    if (segs.length > 1 && segs[0].toLowerCase() === "library" && !pickByName(entries, segs[0]).ok) segs = segs.slice(1);
    // An npm spec like "@scope/pkg@1.0" has a slash in its name, so try the whole rest as one name first.
    const whole = pickByName(entries, segs.join("/"));
    if (whole.ok) return { ok: true, value: { kind: "agent-tool", path: agentToolEntryPath(whole.item), entry: whole.item } };
    const pick = pickByName(entries, segs[0]);
    if (!pick.ok) return pick.reason === "ambiguous" ? ambiguous(shown, pick.matches) : notFound(shown);
    let entry = pick.item;
    let p = agentToolEntryPath(entry);
    // Inside an uploaded folder: walk down its tree on disk.
    for (const name of segs.slice(1)) {
      const listing = entry.isFolder ? await listAgentToolFolder(prisma, entry.id) : null;
      if (!listing) return notFound(shown);
      const child = pickByName(listing.entries, name);
      if (!child.ok) return child.reason === "ambiguous" ? ambiguous(shown, child.matches) : notFound(shown);
      entry = child.item;
      p = joinFilesPath(p, entry.name);
    }
    return { ok: true, value: { kind: "agent-tool", path: p, entry } };
  }

  let top: Row;
  let chain: Row[];
  let remaining: string[];
  if (lower === TASK_OUTPUTS_NAME.toLowerCase()) {
    if (rest.length === 0) return { ok: true, value: { kind: "task-outputs", path: TASK_OUTPUTS_NAME } };
    const roots: Row[] = await prisma.file.findMany({ where: TASK_OUTPUT_ROOTS, select: rowSelect, orderBy: { createdAt: "desc" } });
    const pick = pickByName(roots, rest[0]);
    if (!pick.ok) return pick.reason === "ambiguous" ? ambiguous(shown, pick.matches) : notFound(shown);
    top = pick.item;
    remaining = rest.slice(1);
  } else {
    // The user's own top level; a "files/<run>/…" relative path names a task output folder at the root.
    const userRoots: Row[] = await prisma.file.findMany({ where: USER_ROOTS, select: rowSelect });
    let pick = pickByName(userRoots, first);
    if (!pick.ok && pick.reason === "not_found") {
      const outputRoots: Row[] = await prisma.file.findMany({ where: TASK_OUTPUT_ROOTS, select: rowSelect });
      pick = pickByName(outputRoots, first);
    }
    if (!pick.ok) return pick.reason === "ambiguous" ? ambiguous(shown, pick.matches) : notFound(shown);
    top = pick.item;
    remaining = rest;
  }
  chain = [top];
  for (const name of remaining) {
    const parent = chain[chain.length - 1];
    if (!parent.isFolder) return notFound(shown);
    const children: Row[] = await prisma.file.findMany({ where: { parentId: parent.id }, select: rowSelect });
    const pick = pickByName(children, name);
    if (!pick.ok) return pick.reason === "ambiguous" ? ambiguous(shown, pick.matches) : notFound(shown);
    chain = [...chain, pick.item];
  }
  return { ok: true, value: { kind: "row", path: fileRowPath(chain), row: chain[chain.length - 1], chain } };
}

function ambiguous(shown: string, matches: { id: string }[]): Resolved<never> {
  return { ok: false, error: `${shown} matches ${matches.length} items — pass one of these ids instead: ${matches.map((m) => m.id).join(", ")}.` };
}

/** The browse path of an Agent tools entry: "Agent tools/<item>", or "Agent tools/<item>/<sub>/…" inside an uploaded folder. */
async function agentToolPathOf(entry: AgentToolEntry): Promise<string> {
  const ref = parseAgentToolEntryId(entry.id);
  if (ref?.kind !== "file" || ref.rel.length === 0) return agentToolEntryPath(entry);
  const top = await findAgentToolEntry(prisma, `${AGENT_TOOLS_FOLDER_ID}:file:${ref.id}`);
  return [AGENT_TOOLS_NAME, top?.name ?? ref.id, ...ref.rel].join("/");
}

function isFolderTarget(t: FilesTarget): boolean {
  return t.kind === "root" || t.kind === "task-outputs" || t.kind === "agent-tools" || (t.kind === "agent-tool" && t.entry.isFolder) || (t.kind === "row" && t.row.isFolder);
}

/** A folder's direct children, ordered like the Files browser. */
async function childrenOf(target: FilesTarget): Promise<FilesEntry[]> {
  switch (target.kind) {
    case "root": {
      const rows: Row[] = await prisma.file.findMany({ where: USER_ROOTS, select: rowSelect, orderBy: ROW_ORDER });
      return [...rootVirtualEntries(), ...rows.map((r) => fileRowEntry(r, r.name))];
    }
    case "task-outputs": {
      const rows: Row[] = await prisma.file.findMany({
        where: TASK_OUTPUT_ROOTS,
        select: rowSelect,
        orderBy: [{ isFolder: "desc" }, { createdAt: "desc" }],
      });
      return rows.map((r) => fileRowEntry(r, joinFilesPath(TASK_OUTPUTS_NAME, r.name)));
    }
    case "agent-tools": {
      const entries = await listAgentToolEntries(prisma);
      return entries.map((e) => agentToolFilesEntry(e));
    }
    case "agent-tool": {
      // An uploaded folder (or a folder inside one): read from disk.
      const listing = target.entry.isFolder ? await listAgentToolFolder(prisma, target.entry.id) : null;
      return (listing?.entries ?? []).map((e) => agentToolFilesEntry(e, target.path));
    }
    case "row": {
      const rows: Row[] = await prisma.file.findMany({ where: { parentId: target.row.id }, select: rowSelect, orderBy: ROW_ORDER });
      return rows.map((r) => fileRowEntry(r, joinFilesPath(target.path, r.name)));
    }
    default:
      return [];
  }
}

/**
 * A folder's contents. Recursive listings walk breadth-first (a folder's children come after
 * every entry at its level) and stop at MAX_RECURSIVE_ENTRIES.
 */
export async function listFolder(target: FilesTarget, recursive: boolean): Promise<Resolved<{ entries: FilesEntry[]; truncated: boolean }>> {
  if (!isFolderTarget(target)) return { ok: false, error: `'${target.path}' is a file, not a folder — use get_file_info or read_file.` };
  const first = await childrenOf(target);
  if (!recursive) return { ok: true, value: { entries: first, truncated: false } };

  const out: FilesEntry[] = [];
  let frontier = first;
  while (frontier.length > 0) {
    const room = MAX_RECURSIVE_ENTRIES - out.length;
    if (frontier.length > room) {
      out.push(...frontier.slice(0, room));
      return { ok: true, value: { entries: out, truncated: true } };
    }
    out.push(...frontier);
    const folders = frontier.filter((e) => e.type === "folder");
    const next: FilesEntry[] = [];
    const rowFolders = new Map<string, string>(); // id → path
    for (const f of folders) {
      if (f.id === TASK_OUTPUTS_FOLDER_ID) next.push(...(await childrenOf({ kind: "task-outputs", path: f.path })));
      else if (f.id === AGENT_TOOLS_FOLDER_ID) next.push(...(await childrenOf({ kind: "agent-tools", path: f.path })));
      else if (isAgentToolEntryId(f.id)) {
        const listing = await listAgentToolFolder(prisma, f.id);
        next.push(...(listing?.entries ?? []).map((e) => agentToolFilesEntry(e, f.path)));
      } else rowFolders.set(f.id, f.path);
    }
    if (rowFolders.size > 0) {
      const rows: Row[] = await prisma.file.findMany({
        where: { parentId: { in: [...rowFolders.keys()] } },
        select: rowSelect,
        orderBy: ROW_ORDER,
      });
      for (const r of rows) next.push(fileRowEntry(r, joinFilesPath(rowFolders.get(r.parentId!)!, r.name)));
    }
    frontier = next;
  }
  return { ok: true, value: { entries: out, truncated: false } };
}

/** Search results are capped here before paging (search_files reports `capped`). */
const SEARCH_SCAN_CAP = 2000;

/**
 * Files whose name (or text content) contains `q`, like the Files search box — newest first —
 * then Agent tools entries (reference files/folders, downloads, packages) whose name or description matches.
 */
export async function searchFiles(q: string): Promise<{ entries: (FilesEntry & { matchedIn: "name" | "content" | "description" })[]; capped: boolean }> {
  const rows: Row[] = await prisma.file.findMany({
    where: { isFolder: false, OR: [{ name: { contains: q } }, { content: { contains: q } }] },
    orderBy: { updatedAt: "desc" },
    select: rowSelect,
    take: SEARCH_SCAN_CAP + 1,
  });
  const capped = rows.length > SEARCH_SCAN_CAP;
  const hits = rows.slice(0, SEARCH_SCAN_CAP);

  // Paths from one read of every folder, rather than walking up per hit.
  const folders: Pick<Row, "id" | "name" | "parentId" | "taskId" | "taskOutput">[] = hits.length
    ? await prisma.file.findMany({ where: { isFolder: true }, select: { id: true, name: true, parentId: true, taskId: true, taskOutput: true } })
    : [];
  const byId = new Map(folders.map((f) => [f.id, f]));
  const pathOf = (row: Row) => {
    const chain: Pick<Row, "name" | "parentId" | "taskId" | "taskOutput">[] = [row];
    let parent = row.parentId ? byId.get(row.parentId) : undefined;
    let guard = 0;
    while (parent && guard++ < 64) {
      chain.unshift(parent);
      parent = parent.parentId ? byId.get(parent.parentId) : undefined;
    }
    return fileRowPath(chain);
  };
  const needle = q.toLowerCase();
  const entries: (FilesEntry & { matchedIn: "name" | "content" | "description" })[] = hits.map((r) => ({
    ...fileRowEntry(r, pathOf(r)),
    matchedIn: r.name.toLowerCase().includes(needle) ? "name" : "content",
  }));

  for (const e of await listAgentToolEntries(prisma)) {
    const inName = e.name.toLowerCase().includes(needle);
    if (inName || e.agentTool.description.toLowerCase().includes(needle)) {
      entries.push({ ...agentToolFilesEntry(e), matchedIn: inName ? "name" : "description" });
    }
  }
  return { entries, capped };
}

/** get_file_info's answer for a target. */
export async function fileInfo(target: FilesTarget) {
  switch (target.kind) {
    case "root":
      return { id: null, name: "Files", path: "", type: "folder", note: "The top level of Files. list_files shows what's in it." };
    case "task-outputs":
      return { id: TASK_OUTPUTS_FOLDER_ID, name: TASK_OUTPUTS_NAME, path: target.path, type: "folder", virtual: true,
        count: await prisma.file.count({ where: TASK_OUTPUT_ROOTS }),
        note: "Every task's saved output, one folder per run (Title, Title (v2), …)." };
    case "agent-tools":
      return { id: AGENT_TOOLS_FOLDER_ID, name: AGENT_TOOLS_NAME, path: target.path, type: "folder", virtual: true,
        note: "Everything agents can use: plugin downloads, packages and files approved from agents' tool requests, and reference files and folders the user uploaded (or agents saved), each offered to agents on every matching task with its description. list_agent_tools summarises them." };
    case "row": {
      const r = target.row;
      const topIsOutput = isTaskOutputRoot(target.chain[0]);
      return {
        id: r.id,
        ...(!r.isFolder && { fileId: r.id }),
        name: r.name,
        path: target.path,
        type: r.isFolder ? "folder" : "file",
        ...(r.isFolder
          ? { childCount: await prisma.file.count({ where: { parentId: r.id } }) }
          : { size: r.size, mimeType: r.mimeType ?? contentTypeFor(r.name) }),
        createdAt: r.createdAt.toISOString(),
        modifiedAt: new Date(r.updatedAt).toISOString(),
        lastAccessedAt: r.lastAccessedAt?.toISOString() ?? null,
        lastAccessedBy: r.lastAccessedBy,
        protected: r.protected,
        ...(topIsOutput && (() => {
          const top = target.chain[0];
          return top.task
            ? { task: { id: top.task.id, title: top.task.title } }
            : top.taskId ? { task: { id: top.taskId } } : { taskDeleted: true };
        })()),
        // Pasted into a task's description, the worker copies it into the workspace at this path.
        referencePath: fileRefPath(target.chain.map((c) => c.name)),
      };
    }
    case "agent-tool": {
      const e = target.entry;
      const t = e.agentTool;
      const ref = parseAgentToolEntryId(e.id)!;
      const base = {
        id: e.id,
        ...(t.openable && { fileId: e.id }),
        name: e.name,
        path: target.path,
        type: e.isFolder ? "folder" : "file",
        size: e.size,
        mimeType: e.mimeType,
        createdAt: e.createdAt || null,
        modifiedAt: e.updatedAt || null,
        protected: false,
        kind: t.kind,
        kindLabel: t.kindLabel,
        status: t.status,
        ...(t.detail && { detail: t.detail }),
        ...(t.path && { agentPath: t.path }),
        downloadable: t.openable,
      };
      if (ref.kind === "file" && ref.rel.length > 0) {
        return { ...base, description: t.description, partOf: agentToolEntryPathPrefix(target.path, ref.rel.length) };
      }
      if (ref.kind === "file") {
        const item = await prisma.agentToolFile.findUnique({ where: { id: ref.id } });
        const workloads = parseAgentToolWorkloads(item?.workloads);
        return {
          ...base,
          ...(item?.isFolder && { fileCount: item.fileCount }),
          lastAccessedAt: e.lastAccessedAt,
          lastAccessedBy: e.lastAccessedBy,
          description: item?.description ?? "",
          workloads: workloads ?? "all",
          savedBy: item?.sourceTaskId
            ? { type: "agent", taskId: item.sourceTaskId, ...(e.task && { taskTitle: e.task.title }) }
            : { type: "user" },
        };
      }
      return {
        ...base,
        description: t.description,
        ...(e.task && { requestedByTask: { id: e.task.id, title: e.task.title } }),
      };
    }
  }
}

/** read_file: a text file's content, with read_task_file's limits. */
export type FilesTextResult =
  | { ok: true; content: string; size: number; modifiedAt: string }
  | { ok: false; reason: string; error: string };

export async function readFilesText(target: FilesTarget, maxBytes: number): Promise<FilesTextResult> {
  if (isFolderTarget(target)) return { ok: false, reason: "is_directory", error: `'${target.path}' is a folder — use list_files.` };
  let result: SavedReadResult;
  if (target.kind === "row") {
    const row = await prisma.file.findUnique({
      where: { id: target.row.id },
      select: { content: true, diskPath: true, blob: true, size: true, updatedAt: true },
    });
    if (!row) return { ok: false, reason: "not_found", error: `'${target.path}' was not found.` };
    result = await readFileRowText(row, maxBytes);
    if (result.ok) void recordFileAccess(prisma, [target.row.id], "agent");
  } else if (target.kind === "agent-tool") {
    const disk = await agentToolDiskFile(prisma, target.entry.id);
    if (!disk) {
      return { ok: false, reason: "not_a_file", error: `'${target.path}' is a ${target.entry.agentTool.kindLabel.toLowerCase()}, not a single file — get_file_info describes it.` };
    }
    result = await readDiskText(disk.path, maxBytes);
    const ref = parseAgentToolEntryId(target.entry.id);
    if (result.ok && ref?.kind === "file") void recordAgentToolFileAccess(prisma, [ref.id], "agent");
  } else {
    return { ok: false, reason: "not_found", error: `'${target.path}' was not found.` };
  }
  if (result.ok) return result;
  const why = { not_found: "was not found (its bytes are missing)", too_large: "is too large to read", binary: "looks like a binary file" }[result.reason];
  const hint = result.reason === "too_large" || result.reason === "binary" ? " Use get_download_url with its fileId to download it instead." : "";
  return { ok: false, reason: result.reason, error: `'${target.path}' ${why}.${hint}` };
}

/** The path of the top-level Agent tools item something `depth` levels inside it belongs to. */
function agentToolEntryPathPrefix(p: string, depth: number): string {
  return p.split("/").slice(0, -depth).join("/");
}
