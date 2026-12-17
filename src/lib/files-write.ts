// Pure half of writing to the Files section from the API and MCP: folder-path checks and
// free-name picking (DB half: files-write-store.ts). The UI's routes have their own forms of
// these checks; the rules match.
import { AGENT_TOOLS_NAME, TASK_OUTPUTS_NAME, splitFilesPath } from "./files-browse";

/** Most files one upload_files call / POST /api/v1/files may take. */
export const MAX_BULK_FILES = 500;
/** Deepest folder path create_folder makes. */
export const MAX_FOLDER_DEPTH = 32;
const MAX_NAME_LENGTH = 255;

/** A folder or file name as stored: trimmed, no separators, not "." or "..". Null when unusable. */
export function cleanEntryName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const name = raw.trim();
  if (!name || name === "." || name === ".." || /[/\\]/.test(name) || name.length > MAX_NAME_LENGTH) return null;
  if (/[\u0000-\u001f]/.test(name)) return null;
  return name;
}

/**
 * The segments of a folder path the user can write to, e.g. "Shoots/2026-12" → ["Shoots",
 * "2026-12"]. [] is the top level. Refuses the virtual folders (Task outputs, Agent tools),
 * which only the app writes to.
 */
export function writableFolderPath(raw: unknown): { ok: true; parts: string[] } | { ok: false; error: string } {
  if (raw !== undefined && raw !== null && typeof raw !== "string") return { ok: false, error: "'path' must be a string." };
  const parts = splitFilesPath(raw as string | null | undefined);
  if (parts.length > MAX_FOLDER_DEPTH) return { ok: false, error: `Folder paths can be at most ${MAX_FOLDER_DEPTH} levels deep.` };
  for (const p of parts) {
    if (p === ".." || !cleanEntryName(p)) return { ok: false, error: `'${p}' isn't a usable folder name.` };
  }
  const first = parts[0]?.toLowerCase();
  if (first === TASK_OUTPUTS_NAME.toLowerCase() || first === AGENT_TOOLS_NAME.toLowerCase()) {
    return { ok: false, error: `Files can't be added to ${parts[0]}. Pick a folder of your own, e.g. 'Footage/${parts.slice(1).join("/") || "December"}'.` };
  }
  return { ok: true, parts };
}

/** `name`, or "name (2).ext", … — the first one not in `taken`. */
export function freeEntryName(name: string, taken: Set<string>): string {
  if (!taken.has(name)) return name;
  const dot = name.lastIndexOf(".");
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  for (let n = 1; ; n++) {
    const candidate = `${stem} (${n})${ext}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** The last path segment of a local file path (either separator), for a default upload name. */
export function baseName(filePath: string): string {
  const parts = filePath.replace(/\\/g, "/").split("/").filter(Boolean);
  return parts[parts.length - 1] ?? "";
}
