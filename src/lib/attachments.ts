// Where task image attachments (pasted / dropped / "Attach Images" screenshots)
// live on disk, and how the worker gets them into a task's workspace.
//
// The upload route runs in the Next.js app, but the files are read by the worker,
// which in the Docker setup is a *different container*. The directory must therefore
// be on storage both processes share: `ATTACHMENTS_PATH` (docker-compose points it at
// the shared `/data` volume), falling back to `<cwd>/data/attachments` for a local
// `npm run dev` + `npm run worker`, where both processes share the checkout.
//
// This used to be hard-coded to `<cwd>/data/attachments`, which in Docker is inside
// the app container's own filesystem: the upload "succeeded", the prompt told the
// agent the screenshot had been copied into its workspace, and the worker silently
// skipped the copy because the file didn't exist on its side.

import fs from "fs";
import path from "path";

export function getAttachmentsDir(): string {
  const configured = process.env.ATTACHMENTS_PATH?.trim();
  return path.resolve(/*turbopackIgnore: true*/ configured || path.join(process.cwd(), "data/attachments"));
}

export interface StoredAttachment {
  name: string;
  path: string;
}

/**
 * The on-disk location of a stored attachment, or null when it can't be found.
 * Tries the recorded path first, then the same file name in the current
 * attachments directory — the recorded path is absolute and was written by
 * whichever process handled the upload, so it may not be valid in this one.
 */
export function resolveAttachmentPath(att: Pick<StoredAttachment, "path">, dir: string = getAttachmentsDir()): string | null {
  if (att.path && fs.existsSync(att.path)) return att.path;
  const base = path.basename(att.path ?? "");
  if (!base) return null;
  const candidate = path.join(/*turbopackIgnore: true*/ dir, base);
  return fs.existsSync(/*turbopackIgnore: true*/ candidate) ? candidate : null;
}

export interface CopyAttachmentsResult {
  /** Workspace-relative paths of the files that were copied. */
  copied: string[];
  /** Attachments that couldn't be found or copied, with the reason. */
  missing: { name: string; reason: string }[];
  /** The directory the files were copied into. */
  targetDir: string;
}

/**
 * Copies a task's attachments into its workspace (the root, or `folder` under it)
 * so the agent can open them. Never throws — anything that can't be copied is
 * reported in `missing` so the caller can log it instead of failing silently.
 */
export function copyAttachmentsToWorkspace(
  attachments: StoredAttachment[],
  workspace: string,
  folder?: string | null,
  dir: string = getAttachmentsDir(),
): CopyAttachmentsResult {
  const cleanFolder = (folder ?? "").trim().replace(/^\/+|\/+$/g, "");
  const root = path.resolve(workspace);
  const wanted = cleanFolder ? path.resolve(root, cleanFolder) : root;
  // Guard against path traversal — must stay inside the workspace.
  const targetDir = wanted === root || wanted.startsWith(root + path.sep) ? wanted : root;

  const result: CopyAttachmentsResult = { copied: [], missing: [], targetDir };
  for (const att of attachments) {
    const name = path.basename(att.name || att.path || "");
    if (!name) {
      result.missing.push({ name: att.name || "(unnamed)", reason: "attachment has no file name" });
      continue;
    }
    const source = resolveAttachmentPath(att, dir);
    if (!source) {
      result.missing.push({ name, reason: `file not found (looked for ${att.path} and in ${dir})` });
      continue;
    }
    try {
      fs.mkdirSync(targetDir, { recursive: true });
      fs.copyFileSync(source, path.join(targetDir, name));
      result.copied.push(path.relative(root, path.join(targetDir, name)) || name);
    } catch (err) {
      result.missing.push({ name, reason: err instanceof Error ? err.message : String(err) });
    }
  }
  return result;
}

// ── Files sent with a task message (the task page's "Send a follow-up" / "Guide the agent"
// box). The browser uploads them first (chunks → POST /api/tasks/attachments { uploadIds }),
// then sends the resulting records along with the message; sendTaskMessage() adds them to
// the task's attachments so the worker copies them into the workspace on the next run.

export interface MessageAttachment {
  id: string;
  name: string;
  path: string;
  mimeType: string;
  size: number;
}

/**
 * The attachment records a client sent with a message, keeping only ones that point at an
 * existing file inside the attachments directory (so a message can't make the worker copy
 * an arbitrary host file into a workspace). The display name is reduced to a base name.
 */
export function validateMessageAttachments(raw: unknown, dir: string = getAttachmentsDir()): MessageAttachment[] {
  if (!Array.isArray(raw)) return [];
  const root = path.resolve(/*turbopackIgnore: true*/ dir);
  const out: MessageAttachment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const a = item as Record<string, unknown>;
    if (typeof a.path !== "string" || typeof a.name !== "string") continue;
    const resolved = path.resolve(a.path);
    if (!resolved.startsWith(root + path.sep) || !fs.existsSync(resolved)) continue;
    const name = path.basename(a.name.trim());
    if (!name || name === "." || name === "..") continue;
    out.push({
      id: typeof a.id === "string" && a.id ? a.id : path.basename(resolved).split(".")[0],
      name,
      path: resolved,
      mimeType: typeof a.mimeType === "string" ? a.mimeType : "application/octet-stream",
      size: typeof a.size === "number" && Number.isFinite(a.size) ? a.size : 0,
    });
  }
  return out;
}

/** "shot.png" → "shot (2).png" until the name isn't in `taken`. */
function freeName(name: string, taken: Set<string>): string {
  if (!taken.has(name)) return name;
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  for (let i = 2; ; i++) {
    const candidate = `${stem} (${i})${ext}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/**
 * Appends a message's attachments to the task's stored list (the `Task.attachments` JSON).
 * Names already used by the task's files are suffixed so a new file never overwrites an
 * older one in the workspace; an attachment already on the task (same path) isn't added twice.
 */
export function mergeMessageAttachments(
  existingJson: string | null | undefined,
  added: MessageAttachment[],
): { all: MessageAttachment[]; added: MessageAttachment[] } {
  let existing: MessageAttachment[] = [];
  if (existingJson) {
    try {
      const parsed = JSON.parse(existingJson);
      if (Array.isArray(parsed)) existing = parsed;
    } catch { /* malformed: start over */ }
  }
  const taken = new Set(existing.map((a) => a.name));
  const paths = new Set(existing.map((a) => a.path));
  const fresh: MessageAttachment[] = [];
  for (const att of added) {
    if (paths.has(att.path)) continue;
    const name = freeName(att.name, taken);
    taken.add(name);
    paths.add(att.path);
    fresh.push({ ...att, name });
  }
  return { all: [...existing, ...fresh], added: fresh };
}

/** The note appended to a message so the agent knows which files came with it and where they are. */
export function describeMessageAttachments(added: Pick<MessageAttachment, "name">[], folder?: string | null): string {
  if (added.length === 0) return "";
  const cleanFolder = (folder ?? "").trim().replace(/^\/+|\/+$/g, "");
  const where = cleanFolder ? `\`${cleanFolder}/\`` : "the workspace root";
  const lines = added.map((a) => `- ${cleanFolder ? `${cleanFolder}/${a.name}` : a.name}`);
  return `Attached file${added.length === 1 ? "" : "s"} (copied into ${where}):\n${lines.join("\n")}`;
}
