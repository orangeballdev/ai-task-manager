// Finder-style middle truncation: when a name doesn't fit, keep its start and its end
// ("Screen Recording 2026-…11.42.07.mov") so both the prefix and the extension stay visible.
// Pure — the text measurer is injected (a canvas in the browser, a fake in tests); the React
// side is src/components/MiddleTruncate.tsx.

export type MeasureText = (text: string) => number;

export const ELLIPSIS = "…";

/**
 * How many lines `text` takes when wrapped greedily at `maxWidth`, the way the browser wraps
 * with `overflow-wrap: anywhere`: break after spaces and hyphens, and inside a word only when
 * the word alone is wider than a line.
 */
export function countWrappedLines(text: string, maxWidth: number, measure: MeasureText): number {
  if (maxWidth <= 0) return Infinity;
  const tokens = text.match(/[^\s-]*[\s-]*/g)?.filter(Boolean) ?? [];
  let lines = 1;
  let lineWidth = 0;
  for (const token of tokens) {
    const visible = measure(token.trimEnd());
    if (lineWidth + visible <= maxWidth) {
      lineWidth += measure(token);
      continue;
    }
    if (lineWidth > 0) {
      lines++;
      lineWidth = 0;
    }
    if (visible <= maxWidth) {
      lineWidth = measure(token);
      continue;
    }
    // A word wider than a line: broken anywhere, character by character.
    for (const ch of Array.from(token)) {
      const w = measure(ch);
      if (lineWidth + w > maxWidth && lineWidth > 0 && ch.trim()) {
        lines++;
        lineWidth = 0;
      }
      lineWidth += w;
    }
  }
  return lines;
}

/** Keep `keep` characters of `chars`: the first half (rounded up) and the rest from the end. */
function joinEnds(chars: string[], keep: number): string {
  const front = Math.ceil(keep / 2);
  const back = keep - front;
  const head = chars.slice(0, front).join("").trimEnd();
  const tail = back > 0 ? chars.slice(chars.length - back).join("").trimStart() : "";
  return `${head}${ELLIPSIS}${tail}`;
}

/**
 * `text` unchanged when it fits in `maxLines` lines of `maxWidth`, otherwise the longest
 * "start…end" version of it that does.
 */
export function middleTruncate(
  text: string,
  maxWidth: number,
  maxLines: number,
  measure: MeasureText,
): string {
  if (!text || maxWidth <= 0) return text;
  const lines = Math.max(1, maxLines);
  const fits = (s: string) => countWrappedLines(s, maxWidth, measure) <= lines;
  if (fits(text)) return text;

  const chars = Array.from(text);
  let lo = 0;
  let hi = chars.length - 1;
  // Largest `keep` that still fits (fitting is monotonic in `keep` for practical purposes).
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(joinEnds(chars, mid))) lo = mid;
    else hi = mid - 1;
  }
  return joinEnds(chars, lo);
}
