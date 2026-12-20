/**
 * Keeping connector tool results small: page sizes, text caps and content windows.
 *
 * Every list tool returns at most `MAX_PAGE_SIZE` items per call (default
 * `DEFAULT_PAGE_SIZE`) with a cursor for the next page, and summaries/snippets instead
 * of bodies. Read tools return a `DEFAULT_CONTENT_CHARS` excerpt unless the agent asks
 * for `full: true`, which is still windowed at `MAX_CONTENT_CHARS` per call with an
 * `offset` to continue. Finally the whole serialized result is capped at
 * `MAX_RESULT_CHARS` (capResult()). Pure; unit-tested.
 */

export const DEFAULT_PAGE_SIZE = 10;
export const MAX_PAGE_SIZE = 50;
/** Excerpt length when the agent didn't ask for the full content. */
export const DEFAULT_CONTENT_CHARS = 2_000;
/** Longest content window one call returns, even with full: true. */
export const MAX_CONTENT_CHARS = 40_000;
/** Snippets in list results. */
export const SNIPPET_CHARS = 240;
/** Hard cap on one tool result, serialized. */
export const MAX_RESULT_CHARS = 60_000;

/** A page size from tool arguments, clamped to [1, max]. */
export function clampPageSize(value: unknown, def = DEFAULT_PAGE_SIZE, max = MAX_PAGE_SIZE): number {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(1, Math.floor(n)));
}

/** One line, whitespace collapsed, cut at `max` chars with an ellipsis. */
export function snippet(text: string | null | undefined, max = SNIPPET_CHARS): string {
  const flat = (text ?? "").replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

export interface ContentWindow {
  /** The returned slice. */
  content: string;
  /** Total length of the content. */
  totalChars: number;
  offset: number;
  /** True when more content follows the slice. */
  truncated: boolean;
  /** Offset to pass to read the next slice, when truncated. */
  nextOffset?: number;
  note?: string;
}

/**
 * A window of `text`: the first DEFAULT_CONTENT_CHARS by default; with `full`, up to
 * MAX_CONTENT_CHARS from `offset` (or `maxChars` when smaller).
 */
export function contentWindow(
  text: string,
  opts: { full?: boolean; offset?: unknown; maxChars?: unknown } = {},
): ContentWindow {
  const total = text.length;
  const rawOffset = typeof opts.offset === "number" ? opts.offset : Number(opts.offset ?? 0);
  const offset = Number.isFinite(rawOffset) ? Math.min(Math.max(0, Math.floor(rawOffset)), total) : 0;
  const limit = opts.full ? MAX_CONTENT_CHARS : DEFAULT_CONTENT_CHARS;
  const asked = typeof opts.maxChars === "number" && opts.maxChars > 0 ? Math.floor(opts.maxChars) : limit;
  const size = Math.min(asked, MAX_CONTENT_CHARS);
  const end = Math.min(total, offset + size);
  const truncated = end < total;
  return {
    content: text.slice(offset, end),
    totalChars: total,
    offset,
    truncated,
    ...(truncated && {
      nextOffset: end,
      note: opts.full
        ? `Showing characters ${offset}–${end} of ${total}. Call again with offset: ${end} for more.`
        : `Excerpt of ${end - offset} of ${total} characters. Pass full: true (and offset) to read more.`,
    }),
  };
}

/**
 * Final guard on a tool result: if its JSON is over `max` chars, long strings are cut
 * (longest first) until it fits, and `_truncated` says so. Arrays are shortened when
 * strings alone can't get it under the cap.
 */
export function capResult<T>(value: T, max = MAX_RESULT_CHARS): T | (T & { _truncated: string }) {
  let json = JSON.stringify(value);
  if (json === undefined || json.length <= max) return value;
  const clone = JSON.parse(json) as unknown;

  // Collect string slots, longest first, and halve them until the whole fits.
  for (let pass = 0; pass < 12 && json.length > max; pass++) {
    const slots: { holder: Record<string, unknown> | unknown[]; key: string | number; len: number }[] = [];
    const walk = (node: unknown) => {
      if (Array.isArray(node)) node.forEach((v, i) => (typeof v === "string" ? slots.push({ holder: node, key: i, len: v.length }) : walk(v)));
      else if (node && typeof node === "object") {
        for (const [k, v] of Object.entries(node)) {
          if (typeof v === "string") slots.push({ holder: node as Record<string, unknown>, key: k, len: v.length });
          else walk(v);
        }
      }
    };
    walk(clone);
    slots.sort((a, b) => b.len - a.len);
    const excess = json.length - max;
    let cut = 0;
    for (const s of slots) {
      if (cut >= excess || s.len < 200) break;
      const str = (s.holder as Record<string | number, string>)[s.key];
      const keep = Math.max(100, Math.floor(str.length / 2));
      (s.holder as Record<string | number, string>)[s.key] = `${str.slice(0, keep)}… [cut]`;
      cut += str.length - keep;
    }
    json = JSON.stringify(clone);
    if (cut === 0) break;
  }
  // Still too big (many small items): drop array tails.
  for (let pass = 0; pass < 20 && json.length > max; pass++) {
    let longest: unknown[] | null = null;
    const find = (node: unknown) => {
      if (Array.isArray(node)) {
        if (!longest || node.length > longest.length) longest = node;
        node.forEach(find);
      } else if (node && typeof node === "object") Object.values(node).forEach(find);
    };
    find(clone);
    const arr = longest as unknown[] | null;
    if (!arr || arr.length <= 1) break;
    arr.splice(Math.ceil(arr.length / 2));
    json = JSON.stringify(clone);
  }
  const out = (clone && typeof clone === "object" && !Array.isArray(clone) ? clone : { result: clone }) as T & { _truncated: string };
  out._truncated = `Result cut to fit ${max} characters. Ask for fewer items (pageSize) or read single items instead.`;
  return out;
}

// ---------------------------------------------------------------------------
// Text extraction helpers
// ---------------------------------------------------------------------------

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };

/** Rough HTML → text (emails): drops scripts/styles, keeps line breaks for blocks and links' URLs. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head)[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<a\s[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, label: string) => `${label} (${href})`)
    .replace(/<(br|\/p|\/div|\/li|\/tr|\/h[1-6])[^>]*>/gi, "\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<[^>]+>/g, "")
    .replace(/&(#?\w+);/g, (m, e: string) => ENTITIES[e.toLowerCase()] ?? (e.startsWith("#") ? String.fromCharCode(Number(e.slice(1)) || 32) : m))
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/\n\s*\n\s*\n+/g, "\n\n")
    .trim();
}

/** base64url (Gmail bodies) → UTF-8. */
export function decodeBase64Url(data: string): string {
  return Buffer.from(data.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
}
