// The Home page's Recent grid: which preview a task's card shows. A real preview when an
// output exists (a design's HTML page, a video's thumbnail or first frame, a markdown
// excerpt, a PR summary with +/- counts), otherwise the peach placeholder with the
// workload icon. Pure — unit-tested in __tests__/home-recent.test.ts; the queries are in
// home-recent-store.ts.
import { isHtmlFile } from "./html-preview";

export interface RecentFile {
  id: string;
  name: string;
  mimeType: string | null;
  size: number | null;
}

export interface DiffStat {
  added: number;
  removed: number;
  files: number;
  paths: string[];
}

export type RecentPreview =
  | { kind: "html"; url: string; label: string }
  | { kind: "image"; url: string; label: string; play: boolean }
  | { kind: "video"; url: string; label: string }
  /** `heading`/`text` are filled in by the store from the file's content (markdownExcerpt()). */
  | { kind: "markdown"; fileId: string; label: string; heading?: string | null; text?: string }
  | { kind: "pr"; label: string; number: number | null; repo: string; target: string | null; title: string; diff: DiffStat | null }
  | { kind: "placeholder"; workload: string };

export interface RecentTaskInput {
  workload: string | null;
  title: string;
  prUrl: string | null;
  prNumber: number | null;
  targetBranch: string | null;
  repos: { alias: string; branch: string | null }[];
}

const IMAGE_EXT = /\.(png|jpe?g|webp|gif|avif)$/i;
const VIDEO_EXT = /\.(mp4|webm|mov|m4v)$/i;
const MARKDOWN_EXT = /\.(md|markdown)$/i;

const inlineUrl = (id: string) => `/api/files/${encodeURIComponent(id)}/download?inline=1`;

function isImage(f: RecentFile): boolean {
  return IMAGE_EXT.test(f.name) || (f.mimeType ?? "").startsWith("image/");
}
function isVideo(f: RecentFile): boolean {
  return VIDEO_EXT.test(f.name) || (f.mimeType ?? "").startsWith("video/");
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** Thumbnails first ("thumbnail.jpg", "thumb-1.png"), then any image, largest-name-agnostic. */
function pickImage(files: RecentFile[]): RecentFile | undefined {
  const images = files.filter(isImage);
  return images.find((f) => /thumb|poster|cover/i.test(f.name)) ?? images[0];
}

export function pickRecentPreview(task: RecentTaskInput, files: RecentFile[], diff: DiffStat | null = null): RecentPreview {
  const workload = task.workload || "coding";
  const html = files.filter((f) => isHtmlFile(f.name, f.mimeType));
  const videos = files.filter(isVideo);
  const markdown = files.filter((f) => MARKDOWN_EXT.test(f.name));

  if (workload === "design" && html.length > 0) {
    const first = html.find((f) => /^index\.html?$/i.test(f.name)) ?? html[0];
    return { kind: "html", url: inlineUrl(first.id), label: `design · ${plural(html.length, "HTML file")}` };
  }
  if (videos.length > 0 || workload === "video") {
    const image = pickImage(files);
    const label = videos.length > 1 ? plural(videos.length, "video") : videos[0]?.name ?? image?.name ?? "video";
    if (image) return { kind: "image", url: inlineUrl(image.id), label, play: videos.length > 0 };
    if (videos[0]) return { kind: "video", url: `${inlineUrl(videos[0].id)}#t=1`, label };
  }
  if (task.prUrl) {
    const repo = task.repos[0];
    return {
      kind: "pr",
      label: task.prNumber ? `PR #${task.prNumber}` : "Pull request",
      number: task.prNumber,
      repo: repo?.alias ?? "",
      target: task.targetBranch ?? repo?.branch ?? null,
      title: task.title,
      diff,
    };
  }
  if (html.length > 0) {
    return { kind: "html", url: inlineUrl(html[0].id), label: html[0].name };
  }
  if (markdown.length > 0) {
    const first = markdown.find((f) => /report|summary|readme/i.test(f.name)) ?? markdown[0];
    return { kind: "markdown", fileId: first.id, label: first.name };
  }
  const image = pickImage(files);
  if (image) return { kind: "image", url: inlineUrl(image.id), label: image.name, play: false };
  return { kind: "placeholder", workload };
}

/** `git diff --shortstat` → counts ("3 files changed, 42 insertions(+), 187 deletions(-)"). */
export function parseShortStat(out: string): Omit<DiffStat, "paths"> | null {
  const files = /(\d+) files? changed/.exec(out);
  if (!files) return null;
  const added = /(\d+) insertions?\(\+\)/.exec(out);
  const removed = /(\d+) deletions?\(-\)/.exec(out);
  return { files: Number(files[1]), added: added ? Number(added[1]) : 0, removed: removed ? Number(removed[1]) : 0 };
}

/**
 * A short plain-text excerpt of a markdown output for its card: the first heading (if any)
 * and the first paragraph-ish lines, markdown syntax stripped.
 */
export function markdownExcerpt(md: string, maxChars = 260): { heading: string | null; text: string } {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  let heading: string | null = null;
  const body: string[] = [];
  let inFence = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (line.startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !line || /^(-{3,}|\|[-:| ]+\|)$/.test(line)) continue;
    const h = /^#{1,6}\s+(.*)$/.exec(line);
    if (h) {
      if (heading === null && body.length === 0) heading = strip(h[1]);
      else if (body.length) break;
      continue;
    }
    body.push(strip(line.replace(/^([-*+]|\d+\.)\s+/, "• ")));
    if (body.join(" ").length >= maxChars) break;
  }
  let text = body.join(" ");
  if (text.length > maxChars) text = `${text.slice(0, maxChars - 1).trimEnd()}…`;
  return { heading, text };
}

function strip(s: string): string {
  return s
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[*_`~]+/g, "")
    .replace(/<[^>]+>/g, "")
    .trim();
}

// ---------------------------------------------------------------------------------------
// Pins (stored per user on the server: RecentPin, src/lib/recent-store.ts)
// ---------------------------------------------------------------------------------------

/**
 * Where pins lived before they moved server-side. The Home grid imports what it finds here
 * once (POST /api/recent/pins/import) and then removes the key.
 */
export const HOME_PINS_KEY = "ctm-home-pins";

export function parsePins(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export function togglePin(pins: string[], id: string): string[] {
  return pins.includes(id) ? pins.filter((p) => p !== id) : [id, ...pins];
}

/** Pinned cards first (most recently pinned first), then the rest in their order. */
export function orderByPins<T extends { id: string }>(items: T[], pins: string[]): T[] {
  const rank = new Map(pins.map((id, i) => [id, i]));
  const pinned = items.filter((i) => rank.has(i.id)).sort((a, b) => rank.get(a.id)! - rank.get(b.id)!);
  return [...pinned, ...items.filter((i) => !rank.has(i.id))];
}

// ---------------------------------------------------------------------------------------
// list_recent / GET /api/v1/recent arguments
// ---------------------------------------------------------------------------------------

/** Home's grid shows 9 cards; list_recent defaults to the same. */
export const RECENT_DEFAULT_LIMIT = 9;
/** Home shows a short Recent list under the composer (pins first); "View all" opens the board. */
export const HOME_RECENT_LIMIT = 6;
export const RECENT_MAX_LIMIT = 50;
/** At most this many pins are imported from a browser in one go. */
export const MAX_PIN_IMPORT = 100;

export type ParsedRecentArgs =
  | { ok: true; value: { pinnedOnly: boolean; limit: number } }
  | { ok: false; message: string };

/** `{ pinnedOnly?, limit? }` from MCP arguments or query-string values ("true", "12"). */
export function parseRecentArgs(raw: Record<string, unknown>): ParsedRecentArgs {
  let pinnedOnly = false;
  const p = raw.pinnedOnly;
  if (p !== undefined && p !== null && p !== "") {
    if (p === true || p === "true" || p === "1") pinnedOnly = true;
    else if (p === false || p === "false" || p === "0") pinnedOnly = false;
    else return { ok: false, message: "pinnedOnly must be true or false." };
  }
  let limit = RECENT_DEFAULT_LIMIT;
  const l = raw.limit;
  if (l !== undefined && l !== null && l !== "") {
    const n = typeof l === "number" ? l : typeof l === "string" && /^\d+$/.test(l.trim()) ? Number(l) : NaN;
    if (!Number.isInteger(n) || n < 1 || n > RECENT_MAX_LIMIT) return { ok: false, message: `limit must be a whole number from 1 to ${RECENT_MAX_LIMIT}.` };
    limit = n;
  }
  return { ok: true, value: { pinnedOnly, limit } };
}

/**
 * What Recent shows, in order: pinned tasks first (newest pin first), then the latest of the
 * rest by updatedAt, `limit` in all. `latest` is already sorted newest first.
 */
export function mergeRecent<T extends { id: string }>(pinned: T[], latest: T[], limit: number, pinnedOnly = false): T[] {
  const seen = new Set(pinned.map((t) => t.id));
  const rest = pinnedOnly ? [] : latest.filter((t) => !seen.has(t.id));
  return [...pinned, ...rest].slice(0, limit);
}
