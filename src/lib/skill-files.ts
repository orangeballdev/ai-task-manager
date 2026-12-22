// Files attached to a Skills Library skill — the pure half (no I/O, client-safe, unit-tested in
// __tests__/skill-files.test.ts). Any file type: reference pictures, templates, scripts, PDFs.
//
// Manual skills get theirs from the UI, the API or MCP; a Git skill's are the files in its
// folder, brought in by the sync and read-only like its text. On every run they're copied next
// to the skill's SKILL.md, so `![example](images/example.png)` in the instructions resolves.
// Disk half: skill-files-disk.ts. DB half: skill-files-store.ts.
import { formatBytes } from "./storage";

/** Every task run copies the whole library into its workspace, so the limits are modest. */
export const SKILL_FILE_MAX_BYTES = 25 * 1024 * 1024;
export const SKILL_FILES_MAX_TOTAL_BYTES = 100 * 1024 * 1024;
export const SKILL_FILES_MAX_COUNT = 100;
const SKILL_FILE_PATH_MAX = 300;
/** How many attachments the prompt names per skill. */
const PROMPT_FILES_MAX = 12;

/** Folders a SKILL.md at a repository's root brings along; anything else there is the repo's own. */
export const GIT_ROOT_SKILL_DIRS = ["assets", "examples", "images", "references", "scripts", "templates"];

/** Marks a signed download link (download-links.ts) as pointing at a SkillFile row. */
export const SKILL_FILE_DOWNLOAD_PREFIX = "skill-file:";
export function isSkillFileDownloadId(id: string): boolean {
  return id.startsWith(SKILL_FILE_DOWNLOAD_PREFIX);
}

export interface SkillFileRecord {
  id: string;
  skillId: string;
  /** Relative to the skill's folder, forward slashes. */
  path: string;
  size: number;
  sha256?: string | null;
  executable: boolean;
}

export interface PublicSkillFile {
  id: string;
  path: string;
  size: number;
}

export function publicSkillFile(file: SkillFileRecord): PublicSkillFile {
  return { id: file.id, path: file.path, size: file.size };
}

/** A safe path inside the skill's folder ("images/a.png"), or why it isn't one. */
export function normalizeSkillFilePath(raw: unknown): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof raw !== "string" || !raw.trim()) return { ok: false, error: "A file name is required." };
  const text = raw.trim().normalize("NFC").replace(/\\/g, "/");
  if (text.startsWith("/") || /^[a-z]:\//i.test(text)) return { ok: false, error: "The path must be relative to the skill's folder." };
  if (/[\u0000-\u001f\u007f]/.test(text)) return { ok: false, error: "The path can't contain control characters." };
  const parts = text.split("/").map((p) => p.trim()).filter((p) => p && p !== ".");
  if (parts.length === 0) return { ok: false, error: "A file name is required." };
  if (parts.includes("..")) return { ok: false, error: "The path must stay inside the skill's folder." };
  if (parts.some((p) => p.startsWith("."))) return { ok: false, error: "Hidden files and folders (starting with a dot) can't be attached." };
  const value = parts.join("/");
  if (value.length > SKILL_FILE_PATH_MAX || parts.some((p) => new TextEncoder().encode(p).length > 255)) {
    return { ok: false, error: "The path is too long." };
  }
  if (value.toLowerCase() === "skill.md") return { ok: false, error: "SKILL.md is the skill itself; edit its instructions instead." };
  return { ok: true, value };
}

/**
 * Why a file can't join (or replace the file at the same path among) `existing`, or null when
 * it can. Paths are compared ignoring case, since a worker's disk may (macOS, Windows).
 */
export function checkSkillFileFits(existing: Pick<SkillFileRecord, "path" | "size">[], path: string, size: number): string | null {
  if (size > SKILL_FILE_MAX_BYTES) {
    return `${path} is ${formatBytes(size)}; a skill's file can be at most ${formatBytes(SKILL_FILE_MAX_BYTES)}. Put bigger files in the Library (Files → Agent tools).`;
  }
  const others = existing.filter((f) => f.path !== path);
  if (others.length >= SKILL_FILES_MAX_COUNT) return `A skill can have at most ${SKILL_FILES_MAX_COUNT} attached files.`;
  if (others.reduce((sum, f) => sum + f.size, size) > SKILL_FILES_MAX_TOTAL_BYTES) {
    return `A skill's attached files can be at most ${formatBytes(SKILL_FILES_MAX_TOTAL_BYTES)} together.`;
  }
  const p = path.toLowerCase();
  const clash = others.find((f) => {
    const o = f.path.toLowerCase();
    return o === p || o.startsWith(`${p}/`) || p.startsWith(`${o}/`);
  });
  return clash ? `${path} clashes with the attached file ${clash.path}.` : null;
}

/** The end of a skill's line in the prompt: " — attached files: `a.png`, `b.pdf` and 3 more". */
export function describeSkillFiles(files: Pick<SkillFileRecord, "path">[]): string {
  if (files.length === 0) return "";
  const shown = files.slice(0, PROMPT_FILES_MAX).map((f) => `\`${f.path.replace(/`/g, "'")}\``).join(", ");
  const more = files.length - PROMPT_FILES_MAX;
  return ` — attached files: ${shown}${more > 0 ? ` and ${more} more` : ""}`;
}

/** Whether a browser can show it as a thumbnail. */
export function isImagePath(path: string): boolean {
  return /\.(png|jpe?g|gif|webp|avif|svg|bmp|ico)$/i.test(path);
}

/**
 * Where the app serves a relative link or image in a skill's text ("images/a.png"), when it
 * names one of the skill's attachments; any other URL is returned unchanged.
 */
export function skillAttachmentUrl(skill: { id: string; files: PublicSkillFile[] }, url: string): string {
  let target = url.split(/[?#]/)[0];
  try {
    target = decodeURIComponent(target);
  } catch {
    // Not percent-encoded: compare it as written.
  }
  const path = normalizeSkillFilePath(target);
  const file = path.ok ? skill.files.find((f) => f.path === path.value) : undefined;
  return file ? skillFileUrl(skill.id, file.id) : url;
}

/** Opens an attachment in the browser (HTML and SVG are served sandboxed). */
export function skillFileUrl(skillId: string, fileId: string): string {
  return `/api/skills/${skillId}/files/${fileId}?inline=1`;
}
