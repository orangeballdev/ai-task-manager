// Files attached to chat messages — pure half (limits, type checks, markers, expansion).
//
// A file goes up first (POST /api/assistant/conversations/[id]/attachments), is stored on
// disk scoped to that conversation (src/lib/assistant-attachments-store.ts), and is then
// sent with a message by id. The user message in the stored history carries only a
// one-line *marker* per file (attachmentMarker()), so the conversation row stays small;
// every time the model is called, expandAttachments() swaps each marker for the file's
// content: text files as a text block, images as image blocks, PDFs as document blocks.
// The expansion is deterministic, so the history prefix (and its prompt cache) is stable.
//
// Only what the model can read is accepted: UTF-8 text/code/data files, PNG/JPEG/GIF/WebP
// images and PDFs, each with its own size limit, checked by extension, declared type and
// the file's first bytes.
import type Anthropic from "@anthropic-ai/sdk";

export type AttachmentKind = "text" | "image" | "pdf";

/** Per-file size limits. Images match the Messages API's 5 MB; all stay under the proxy's 10 MB body buffer. */
export const MAX_ATTACHMENT_BYTES: Record<AttachmentKind, number> = {
  text: 1024 * 1024,
  image: 5 * 1024 * 1024,
  pdf: 8 * 1024 * 1024,
};
/** Largest upload request (one or more files) — under the proxy's 10 MB request-body buffer. */
export const MAX_UPLOAD_REQUEST_BYTES = 9 * 1024 * 1024;
/** Files one message may carry. */
export const MAX_ATTACHMENTS_PER_MESSAGE = 10;
/** Files one conversation may hold in total. */
export const MAX_ATTACHMENTS_PER_CONVERSATION = 100;
/** A text file longer than this is cut off in the model's context (and says so). */
export const MAX_TEXT_CHARS_IN_CONTEXT = 150_000;

const IMAGE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

const TEXT_EXTENSIONS = new Set([
  "txt", "text", "md", "markdown", "mdx", "rst", "adoc", "csv", "tsv", "json", "jsonl", "ndjson", "yaml", "yml", "toml",
  "ini", "cfg", "conf", "xml", "html", "htm", "css", "scss", "sass", "less", "js", "mjs", "cjs", "jsx", "ts", "tsx",
  "py", "rb", "go", "rs", "java", "kt", "kts", "swift", "c", "h", "cc", "cpp", "hpp", "cs", "php", "pl", "lua", "r",
  "scala", "dart", "ex", "exs", "erl", "hs", "clj", "sh", "bash", "zsh", "fish", "ps1", "bat", "sql", "graphql", "gql",
  "proto", "vue", "svelte", "astro", "tf", "hcl", "gradle", "properties", "log", "diff", "patch", "srt", "vtt", "tex",
  "bib", "gitignore", "dockerignore", "editorconfig",
]);

/** Extension-less file names that are text. */
const TEXT_FILE_NAMES = new Set(["dockerfile", "makefile", "procfile", "gemfile", "rakefile", "license", "readme", "changelog", "codeowners"]);

/** The extensions accepted, for the file picker's `accept` attribute. */
export const ACCEPTED_ATTACHMENT_EXTENSIONS = [
  ...Object.keys(IMAGE_TYPES),
  "pdf",
  ...TEXT_EXTENSIONS,
].map((e) => `.${e}`);

export interface AttachmentInfo {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  kind: AttachmentKind;
}

function extensionOf(name: string): string {
  const base = name.toLowerCase();
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return base.startsWith(".") ? base.slice(1) : "";
  return base.slice(dot + 1);
}

/**
 * A file name safe to store and show: the last path segment, control characters and
 * quotes removed, at most 200 characters (keeping the extension).
 */
export function safeAttachmentName(name: string): string {
  const base = (name.split(/[\\/]/).pop() ?? "")
    .replace(/[\u0000-\u001f\u007f"<>]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!base || base === "." || base === "..") return "file";
  if (base.length <= 200) return base;
  const ext = extensionOf(base);
  return ext && ext.length < 20 ? `${base.slice(0, 199 - ext.length)}.${ext}` : base.slice(0, 200);
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export type AttachmentCheck =
  | { ok: true; kind: AttachmentKind; mimeType: string }
  | { ok: false; message: string };

/**
 * Whether a file of this name, declared type and size may be attached, and how it reaches
 * the model. Used by the browser (before uploading) and the server (which also checks the
 * bytes with checkAttachmentBytes()).
 */
export function checkAttachment(name: string, declaredType: string, size: number): AttachmentCheck {
  const ext = extensionOf(name);
  const type = (declaredType || "").toLowerCase().split(";")[0].trim();
  let kind: AttachmentKind | null = null;
  let mimeType = "";
  if (IMAGE_TYPES[ext]) {
    kind = "image";
    mimeType = IMAGE_TYPES[ext];
  } else if (ext === "pdf") {
    kind = "pdf";
    mimeType = "application/pdf";
  } else if (TEXT_EXTENSIONS.has(ext) || TEXT_FILE_NAMES.has(name.toLowerCase()) || type.startsWith("text/")) {
    kind = "text";
    mimeType = "text/plain";
  } else if (Object.values(IMAGE_TYPES).includes(type)) {
    // A clipboard image without a usable extension ("Pasted Graphic", "image"): go by the
    // declared type. The server still checks the bytes (checkAttachmentBytes()).
    kind = "image";
    mimeType = type;
  }
  if (!kind) {
    return {
      ok: false,
      message: type.startsWith("image/")
        ? `${name}: ${type.slice(6).split("+")[0].toUpperCase()} images can't be attached. Use a PNG, JPEG, GIF or WebP image.`
        : `${name}: this file type can't be attached. Attach text, code or data files, PNG/JPEG/GIF/WebP images, or PDFs.`,
    };
  }
  if (size <= 0) return { ok: false, message: `${name} is empty.` };
  const limit = MAX_ATTACHMENT_BYTES[kind];
  if (size > limit) {
    const what = kind === "text" ? "Text files" : kind === "image" ? "Images" : "PDFs";
    return { ok: false, message: `${name} is ${formatBytes(size)}; ${what} can be at most ${formatBytes(limit)}.` };
  }
  return { ok: true, kind, mimeType };
}

function startsWith(bytes: Uint8Array, sig: number[], offset = 0): boolean {
  return sig.every((b, i) => bytes[offset + i] === b);
}

/** The image type a file's first bytes show, or null. */
export function sniffImageType(bytes: Uint8Array): string | null {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38])) return "image/gif";
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)) return "image/webp";
  return null;
}

/**
 * Checks the bytes match the kind: an image is really that image format (the stored type
 * follows the bytes, not the extension), a PDF starts with %PDF-, and a text file is
 * valid UTF-8 without NUL bytes. Returns the type to store.
 */
export function checkAttachmentBytes(name: string, kind: AttachmentKind, mimeType: string, bytes: Uint8Array): AttachmentCheck {
  if (kind === "image") {
    const sniffed = sniffImageType(bytes);
    if (!sniffed) return { ok: false, message: `${name} isn't a PNG, JPEG, GIF or WebP image.` };
    return { ok: true, kind, mimeType: sniffed };
  }
  if (kind === "pdf") {
    if (!startsWith(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) return { ok: false, message: `${name} isn't a PDF.` };
    return { ok: true, kind, mimeType: "application/pdf" };
  }
  if (bytes.includes(0)) return { ok: false, message: `${name} looks like a binary file, not text.` };
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return { ok: false, message: `${name} isn't UTF-8 text.` };
  }
  return { ok: true, kind, mimeType };
}

/**
 * Why a provider can't take this conversation's images/PDFs, or null when it can. The
 * Anthropic API, the Claude CLI and OpenAI-compatible connections all take images (the CLI
 * as stream-json content blocks, OpenAI as image_url parts); Codex is text-only, and the
 * LLM gateway would otherwise refuse the turn mid-stream with a less helpful error.
 * `kinds` are the kinds of the new message's files plus any already in the history (every
 * call resends the whole history).
 */
export function unsupportedAttachmentsMessage(providerType: string | null | undefined, kinds: Iterable<AttachmentKind>): string | null {
  if (providerType !== "codex-cli") return null;
  const media = new Set([...kinds].filter((k) => k !== "text"));
  if (!media.size) return null;
  const what = media.has("image") && media.has("pdf") ? "Images and PDFs" : media.has("image") ? "Images" : "PDFs";
  return `${what} can't be sent to a Codex connection: it only reads text. Pick an Anthropic API or Claude CLI provider in the chat's provider menu, or remove the file.`;
}

// ---------------------------------------------------------------------------
// Markers in the stored history
// ---------------------------------------------------------------------------

const MARKER_RE = /^\[Attached file: (.+) \(([a-z]+\/[a-z0-9.+-]+), [^()]*\) #att:([A-Za-z0-9_-]+)\]$/;

/** The text block that stands for an attached file in the stored history. */
export function attachmentMarker(a: Pick<AttachmentInfo, "id" | "name" | "mimeType" | "size">): string {
  return `[Attached file: ${a.name.replace(/[()\]\n]/g, "")} (${a.mimeType}, ${formatBytes(a.size)}) #att:${a.id}]`;
}

/** The attachment a marker stands for, or null when the text isn't a marker. */
export function parseAttachmentMarker(text: string): { id: string; name: string; mimeType: string } | null {
  const m = MARKER_RE.exec(text);
  return m ? { id: m[3], name: m[1], mimeType: m[2] } : null;
}

function blocksOf(m: Anthropic.MessageParam): Anthropic.ContentBlockParam[] {
  return typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content;
}

/** Ids of every attachment the history's user messages carry, in order, without duplicates. */
export function attachmentIdsInHistory(history: Anthropic.MessageParam[]): string[] {
  const ids: string[] = [];
  for (const m of history) {
    if (m.role !== "user") continue;
    for (const b of blocksOf(m)) {
      if (b.type !== "text") continue;
      const marker = parseAttachmentMarker(b.text);
      if (marker && !ids.includes(marker.id)) ids.push(marker.id);
    }
  }
  return ids;
}

/** An attachment's stored bytes, or null when the file is gone. */
export interface LoadedAttachment {
  id: string;
  name: string;
  mimeType: string;
  kind: AttachmentKind;
  data: Buffer | null;
}

function escapeAttr(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

/** What the model sees in place of one marker. */
export function attachmentContentBlocks(
  marker: { id: string; name: string; mimeType: string },
  loaded: LoadedAttachment | undefined,
): Anthropic.ContentBlockParam[] {
  if (!loaded || !loaded.data) {
    return [{ type: "text", text: `[The attached file "${marker.name}" is no longer available.]` }];
  }
  const name = escapeAttr(loaded.name);
  if (loaded.kind === "image") {
    return [
      { type: "text", text: `Attached image: ${loaded.name}` },
      {
        type: "image",
        source: { type: "base64", media_type: loaded.mimeType as "image/png" | "image/jpeg" | "image/gif" | "image/webp", data: loaded.data.toString("base64") },
      },
    ];
  }
  if (loaded.kind === "pdf") {
    return [
      {
        type: "document",
        title: loaded.name,
        source: { type: "base64", media_type: "application/pdf", data: loaded.data.toString("base64") },
      },
    ];
  }
  let text = loaded.data.toString("utf8");
  let note = "";
  if (text.length > MAX_TEXT_CHARS_IN_CONTEXT) {
    note = `\n[… truncated: showing the first ${MAX_TEXT_CHARS_IN_CONTEXT} of ${text.length} characters]`;
    text = text.slice(0, MAX_TEXT_CHARS_IN_CONTEXT);
  }
  return [{ type: "text", text: `<attached_file name="${name}">\n${text}${note}\n</attached_file>` }];
}

/**
 * The history as the model gets it: every attachment marker in a user message replaced by
 * the file's content. Everything else (assistant turns with their thinking blocks, tool
 * results) is passed through untouched.
 */
export function expandAttachments(
  history: Anthropic.MessageParam[],
  loaded: Map<string, LoadedAttachment>,
): Anthropic.MessageParam[] {
  return history.map((m) => {
    if (m.role !== "user" || typeof m.content === "string") return m;
    if (!m.content.some((b) => b.type === "text" && parseAttachmentMarker(b.text))) return m;
    const content: Anthropic.ContentBlockParam[] = [];
    for (const b of m.content) {
      const marker = b.type === "text" ? parseAttachmentMarker(b.text) : null;
      if (marker) content.push(...attachmentContentBlocks(marker, loaded.get(marker.id)));
      else content.push(b);
    }
    return { ...m, content };
  });
}
