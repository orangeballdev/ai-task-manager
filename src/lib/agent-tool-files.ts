// Reference files in Files → Agent tools: files and folders the user uploads (or an agent
// saves) once for agents to use on any task, such as models (a Whisper .bin, a LoRA), LUTs,
// fonts, brand kits, script kits or reference docs. They sit next to the plugin downloads and
// approved agent packages in Agent tools. Each top-level item has a description that tells the
// agent what it is and when to use it, and can be offered to every workload or only some. The
// worker lists the matching items in the system prompt by absolute path (nothing is copied into
// the workspace, so a multi-GB model costs nothing per task) and sets CTM_AGENT_TOOLS_DIR (and
// the older CTM_LIBRARY_DIR, kept as an alias). This used to be "the Library"; old rows are moved
// in by migrateLibraryToAgentTools(). Pure half; the DB/disk half is agent-tool-files-store.ts.
import { WORKLOAD_PLUGINS } from "../plugins/registry";
import { formatBytes, safeUploadName } from "./storage";

export const AGENT_TOOL_DESCRIPTION_MAX = 1000;
/** Files one upload (a folder) may hold. */
export const MAX_AGENT_TOOL_UPLOAD_FILES = 5000;
/** Folder depth one upload may have (path segments, including the file name). */
export const MAX_AGENT_TOOL_PATH_DEPTH = 32;

export interface AgentToolFileLike {
  id: string;
  /** Top-level file or folder name. */
  name: string;
  isFolder?: boolean;
  description: string;
  /** JSON array of workload ids, or null for every workload. */
  workloads: string | null;
  /** Total bytes. */
  size: number;
  /** Files inside a folder (1 for a file). */
  fileCount?: number;
  /** Task whose agent saved it, null for the user's own upload. */
  sourceTaskId?: string | null;
}

export function parseAgentToolWorkloads(value: string | null | undefined): string[] | null {
  if (!value) return null;
  try {
    const v = JSON.parse(value);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : null;
  } catch {
    return null;
  }
}

export type AgentToolFieldsResult =
  | { ok: true; value: { name?: string; description?: string; workloads?: string | null } }
  | { ok: false; error: string };

/**
 * Validates the editable fields of an Agent tools file or folder. Every field is optional
 * (PATCH); `workloads` is `null`/`[]` for every workload, or a list of known workload ids.
 */
export function parseAgentToolFields(
  body: { name?: unknown; description?: unknown; workloads?: unknown },
  knownWorkloads: string[] = WORKLOAD_PLUGINS.map((p) => p.id),
): AgentToolFieldsResult {
  const value: { name?: string; description?: string; workloads?: string | null } = {};
  if (body.name !== undefined) {
    const name = safeUploadName(body.name);
    if (!name || name !== String(body.name).trim()) return { ok: false, error: "'name' must be a plain file or folder name (no slashes, not starting with a dot)." };
    value.name = name;
  }
  if (body.description !== undefined) {
    if (typeof body.description !== "string") return { ok: false, error: "'description' must be text." };
    const d = body.description.trim();
    if (d.length > AGENT_TOOL_DESCRIPTION_MAX) return { ok: false, error: `'description' is longer than ${AGENT_TOOL_DESCRIPTION_MAX} characters.` };
    value.description = d;
  }
  if (body.workloads !== undefined) {
    if (body.workloads === null) value.workloads = null;
    else if (!Array.isArray(body.workloads) || body.workloads.some((w) => typeof w !== "string")) {
      return { ok: false, error: "'workloads' must be a list of workload ids, or null for every workload." };
    } else {
      const unknown = body.workloads.filter((w) => !knownWorkloads.includes(w));
      if (unknown.length) return { ok: false, error: `Unknown workload${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}.` };
      const ids = [...new Set(body.workloads as string[])];
      value.workloads = ids.length ? JSON.stringify(ids) : null;
    }
  }
  return { ok: true, value };
}

export type UploadLayoutResult =
  | { ok: true; value: { name: string; isFolder: boolean; files: { uploadId: string; segments: string[] }[] } }
  | { ok: false; error: string };

/**
 * Checks the shape of an upload into Agent tools: `[{ uploadId, path }]`, where `path` is the
 * file's path as the browser gave it. One path without a slash is a single file; otherwise every
 * path must sit under the same top-level folder (`bj-kit/scripts/reels/reel_link_av.py`), which
 * becomes the item. Segments must be plain names (no `..`, no dot-files, no backslashes).
 */
export function parseAgentToolUploadLayout(files: unknown): UploadLayoutResult {
  if (!Array.isArray(files) || files.length === 0) return { ok: false, error: "'files' must list at least one { uploadId, path }." };
  if (files.length > MAX_AGENT_TOOL_UPLOAD_FILES) return { ok: false, error: `One upload can hold at most ${MAX_AGENT_TOOL_UPLOAD_FILES} files.` };
  const out: { uploadId: string; segments: string[] }[] = [];
  const seen = new Set<string>();
  for (const f of files as unknown[]) {
    const e = (f && typeof f === "object" ? f : {}) as Record<string, unknown>;
    if (typeof e.uploadId !== "string" || !e.uploadId) return { ok: false, error: "Each file needs an 'uploadId'." };
    if (typeof e.path !== "string" || e.path.includes("\\") || e.path.includes("\0")) return { ok: false, error: "Each file needs a 'path'." };
    const segments = e.path.split("/").filter((s) => s !== "");
    if (segments.length === 0 || segments.length > MAX_AGENT_TOOL_PATH_DEPTH) return { ok: false, error: `'${e.path}' isn't a usable path.` };
    for (const s of segments) {
      if (s === "." || s === ".." || safeUploadName(s) !== s) {
        return { ok: false, error: `'${e.path}' has a part that isn't a plain name (no "..", nothing starting with a dot).` };
      }
    }
    const key = segments.join("/");
    if (seen.has(key)) return { ok: false, error: `'${key}' is listed twice.` };
    seen.add(key);
    out.push({ uploadId: e.uploadId, segments });
  }
  const isFolder = out.some((f) => f.segments.length > 1);
  if (!isFolder) {
    if (out.length > 1) return { ok: false, error: "Several loose files are separate items: add them one at a time, or upload the folder that holds them." };
    return { ok: true, value: { name: out[0].segments[0], isFolder: false, files: out } };
  }
  const name = out[0].segments[0];
  if (out.some((f) => f.segments.length < 2 || f.segments[0] !== name)) {
    return { ok: false, error: "Every file of a folder upload must be inside the same top-level folder." };
  }
  // A path can't be both a file and a folder (a/b as a file and a/b/c).
  const filePaths = new Set(out.map((f) => f.segments.join("/")));
  for (const f of out) {
    for (let i = 1; i < f.segments.length; i++) {
      if (filePaths.has(f.segments.slice(0, i).join("/"))) return { ok: false, error: `'${f.segments.slice(0, i).join("/")}' is both a file and a folder.` };
    }
  }
  return { ok: true, value: { name, isFolder: true, files: out } };
}

/** The reference files and folders a task of `workload` is offered. */
export function agentToolFilesForWorkload<T extends AgentToolFileLike>(files: T[], workload: string | null | undefined): T[] {
  const id = workload || "coding";
  return files.filter((f) => {
    const scope = parseAgentToolWorkloads(f.workloads);
    return !scope || scope.includes(id);
  });
}

/**
 * The "## Agent tools files" system-prompt section: each item's absolute path, size (and file
 * count for folders) and the description. Empty when there are none.
 */
export function buildAgentToolFilesPrompt(files: AgentToolFileLike[], pathOf: (f: AgentToolFileLike) => string): string {
  if (files.length === 0) return "";
  const lines = [
    "## Agent tools files",
    "",
    "The user keeps these files and folders in the task manager's Files → Agent tools for agents to use. They're already on this machine; use them by absolute path when they fit the task (don't download your own copy), and don't modify, move or delete them — copy one into your working directory first if you need to change it. Only use one when its description says it's relevant or the task asks for it.",
    "",
  ];
  for (const f of files) {
    const count = f.fileCount ?? 1;
    const size = f.isFolder ? `folder, ${count} file${count === 1 ? "" : "s"}, ${formatBytes(f.size)}` : formatBytes(f.size);
    const p = f.isFolder ? `${pathOf(f)}/` : pathOf(f);
    lines.push(`- \`${p}\` (${size})${f.description ? ` — ${f.description.replace(/\s+/g, " ")}` : ""}`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------------------------
// Agents saving files to Agent tools. An agent can't write to Files or the Agent tools folder
// itself, and anything under output/ lands in Files → Task outputs, which later tasks never
// see. So when the user asks it to keep something for reuse (a voice clone, a trained model, a
// style guide), it lists the files in AGENT_TOOLS_SAVE_FILE and the worker adds them to Agent
// tools after a successful run (saveRequestedAgentToolFiles() in the worker). Every later task
// of a matching workload is then given their paths ("## Agent tools files").

export const AGENT_TOOLS_SAVE_FILE = ".agent-tools-save.json";
export const AGENT_TOOLS_SAVE_PROCESSED_FILE = ".agent-tools-save.processed.json";
/** What the save file was called while this was "the Library"; still read so older skills and prompts keep working. */
export const LEGACY_LIBRARY_SAVE_FILE = ".library-save.json";
export const LEGACY_LIBRARY_SAVE_PROCESSED_FILE = ".library-save.processed.json";
export const MAX_AGENT_TOOL_SAVES = 20;

export interface AgentToolSaveRequest {
  /** File to save, relative to the workspace root. */
  path: string;
  /** Plain file name in Agent tools. */
  name: string;
  description: string;
  /** JSON array of workload ids, or null for every workload (same as AgentToolFile.workloads). */
  workloads: string | null;
}

/** Whether a workspace-relative path stays inside the workspace. */
function isSafeWorkspacePath(p: string): boolean {
  if (!p || p.startsWith("/") || p.includes("\\") || p.includes("\0")) return false;
  const parts = p.split("/").filter((s) => s !== "" && s !== ".");
  return parts.length > 0 && !parts.includes("..");
}

/**
 * Parses AGENT_TOOLS_SAVE_FILE: a JSON array of `{ path, name?, description, workloads? }`. Bad
 * entries are dropped with a warning naming them, the rest are kept; never throws.
 */
export function parseAgentToolSaveRequests(
  raw: string,
  knownWorkloads: string[] = WORKLOAD_PLUGINS.map((p) => p.id),
  fileName: string = AGENT_TOOLS_SAVE_FILE,
): { requests: AgentToolSaveRequest[]; warnings: string[] } {
  const warnings: string[] = [];
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { requests: [], warnings: [`${fileName} isn't valid JSON, nothing was saved.`] };
  }
  if (!Array.isArray(data)) return { requests: [], warnings: [`${fileName} must be a JSON array, nothing was saved.`] };
  if (data.length > MAX_AGENT_TOOL_SAVES) {
    warnings.push(`Only the first ${MAX_AGENT_TOOL_SAVES} of ${data.length} entries were saved.`);
    data = data.slice(0, MAX_AGENT_TOOL_SAVES);
  }
  const requests: AgentToolSaveRequest[] = [];
  const names = new Set<string>();
  (data as unknown[]).forEach((entry, i) => {
    const label = `Entry ${i + 1}`;
    if (!entry || typeof entry !== "object") return void warnings.push(`${label} isn't an object, skipped.`);
    const e = entry as Record<string, unknown>;
    const p = typeof e.path === "string" ? e.path.trim().replace(/^\.\//, "") : "";
    if (!isSafeWorkspacePath(p)) return void warnings.push(`${label}: 'path' must be a file inside the workspace, skipped.`);
    const fields = parseAgentToolFields(
      { name: e.name ?? p.split("/").pop(), description: e.description ?? "", workloads: e.workloads ?? null },
      knownWorkloads,
    );
    if (!fields.ok) return void warnings.push(`${label} (${p}): ${fields.error} Skipped.`);
    const description = fields.value.description ?? "";
    if (!description) return void warnings.push(`${label} (${p}): a description is required so later tasks know what it is. Skipped.`);
    const name = fields.value.name!;
    if (names.has(name)) return void warnings.push(`${label} (${p}): ${name} is listed twice, skipped.`);
    names.add(name);
    requests.push({ path: p, name, description, workloads: fields.value.workloads ?? null });
  });
  return { requests, warnings };
}

export type AgentToolSavePlan =
  | { action: "create" }
  | { action: "replace"; id: string }
  | { action: "refuse"; reason: string };

/**
 * What saving `name` does to Agent tools: a new name is created; a file an agent saved earlier
 * (sourceTaskId set) is replaced, so an agent can update its own asset; anything the user
 * uploaded — and any folder — is never overwritten.
 */
export function planAgentToolSave(existing: { id: string; sourceTaskId?: string | null; isFolder?: boolean } | null | undefined): AgentToolSavePlan {
  if (!existing) return { action: "create" };
  if (existing.isFolder) return { action: "refuse", reason: "Agent tools already has a folder with that name" };
  if (existing.sourceTaskId) return { action: "replace", id: existing.id };
  return { action: "refuse", reason: "Agent tools already has a file the user uploaded with that name" };
}

/** "## Saving files for later tasks" — appended to every run's system prompt (not rebase/PR-review runs). */
export function buildAgentToolSaveSection(): string {
  return `## Saving files for later tasks
Where your files end up:
- \`output/\` is this task's result. After the run it's saved to the user's Files under "Task outputs" → this task. Later tasks don't see it.
- You can't write into the user's Files folders or the Agent tools folder (\`CTM_AGENT_TOOLS_DIR\`) directly. Don't create an \`agent-tools/\` or similar folder in \`output/\` expecting it to land there: it only becomes a subfolder of this task's output.

When the user wants something kept for future tasks (a voice clone, a trained model, a LUT, a style guide, a prompt template), save it to Files → **Agent tools** instead, and every later task is given its path automatically:
- Write a JSON array to \`${AGENT_TOOLS_SAVE_FILE}\` at the workspace root, one entry per file: \`[{"path": "work/voice/joe_voice.pt", "name": "joe_voice.pt", "description": "What it is and exactly how to use it", "workloads": ["video"]}]\`. \`path\` is relative to the workspace root; \`name\` (a plain file name) defaults to the file's own; \`workloads\` is optional (default: every workload).
- Files only, not folders. The description is all a later agent sees, so put the usage instructions there (loading code, settings, gotchas) instead of a separate README.
- The files are saved once you finish successfully, so don't wait for them. A file an agent saved before under that name is replaced; something the user uploaded with that name isn't, so pick another name.
- Say in your summary what you saved to Agent tools. Don't also put copies in \`output/\` unless they're part of the deliverable.`;
}

// ---------------------------------------------------------------------------------------------
// Moving the old Library in (pure part of migrateLibraryToAgentTools()).

export interface LegacyLibraryRow {
  id: string;
  name: string;
  description: string;
  workloads: string | null;
  size: number;
  sourceTaskId?: string | null;
  lastAccessedAt?: Date | null;
  lastAccessedBy?: string | null;
  createdAt?: Date;
  updatedAt?: Date;
}

/**
 * The AgentToolFile a Library row becomes: same id (so `<dir>/<id>/<name>` paths and
 * `CTM_LIBRARY_DIR/<id>/…` references keep working), description, workloads, saved-by task and
 * access/creation times. A name already taken by another item gets " (library)" before its
 * extension, then a number.
 */
export function libraryRowToAgentToolFile(row: LegacyLibraryRow, takenNames: ReadonlySet<string>) {
  let name = row.name;
  if (takenNames.has(name)) {
    const dot = row.name.lastIndexOf(".");
    const stem = dot > 0 ? row.name.slice(0, dot) : row.name;
    const ext = dot > 0 ? row.name.slice(dot) : "";
    name = `${stem} (library)${ext}`;
    for (let n = 2; takenNames.has(name); n++) name = `${stem} (library ${n})${ext}`;
  }
  return {
    id: row.id,
    name,
    isFolder: false,
    description: row.description ?? "",
    workloads: row.workloads ?? null,
    size: row.size,
    fileCount: 1,
    sourceTaskId: row.sourceTaskId ?? null,
    lastAccessedAt: row.lastAccessedAt ?? null,
    lastAccessedBy: row.lastAccessedBy ?? null,
    ...(row.createdAt ? { createdAt: row.createdAt } : {}),
    ...(row.updatedAt ? { updatedAt: row.updatedAt } : {}),
  };
}
