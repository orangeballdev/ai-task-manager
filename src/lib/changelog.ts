// Parses CHANGELOG.md: the customer-facing "What's new" log shown on the public site
// (the /changelog/ page, the homepage's "What's new" section and changelog.xml).
//
// Format: one `## YYYY-MM-DD · Title` heading per entry, newest first (the parser sorts
// anyway). The first paragraph under the heading is the summary used on the homepage
// and in the feed; everything under the heading is the full markdown body. Anything
// before the first entry heading (the file's title and intro) is ignored.
// Pure, no I/O: unit-tested in src/lib/__tests__/changelog.test.ts.

export interface ChangelogEntry {
  /** ISO date, "2026-11-29". */
  date: string;
  title: string;
  /** First paragraph of the body, as markdown. */
  summary: string;
  /** Full markdown body, without the heading. */
  body: string;
  /** Stable anchor id, "2026-11-29-whats-new-on-the-website". */
  id: string;
}

const HEADING = /^## +(\d{4}-\d{2}-\d{2}) *(?:·|—|–|-|:)\s*(.+?)\s*$/;

function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[`'’]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function isValidDate(date: string): boolean {
  const d = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === date;
}

/**
 * Parses the changelog into entries, newest first. Throws on a `## ` heading that isn't a
 * valid entry heading, so a typo fails the site build instead of silently dropping an entry.
 */
export function parseChangelog(markdown: string): ChangelogEntry[] {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const entries: ChangelogEntry[] = [];
  let current: { date: string; title: string; lines: string[] } | null = null;
  let inFence = false;

  const flush = () => {
    if (!current) return;
    const body = current.lines.join("\n").trim();
    if (!body) throw new Error(`Changelog entry "${current.date} · ${current.title}" has no description`);
    const summary = body.split(/\n\s*\n/)[0].trim();
    entries.push({ date: current.date, title: current.title, summary, body, id: `${current.date}-${slug(current.title)}` });
  };

  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    if (!inFence && line.startsWith("## ")) {
      const m = line.match(HEADING);
      if (!m) throw new Error(`Changelog heading must look like "## YYYY-MM-DD · Title": ${line}`);
      if (!isValidDate(m[1])) throw new Error(`Changelog heading has an invalid date: ${line}`);
      flush();
      current = { date: m[1], title: m[2], lines: [] };
      continue;
    }
    if (current) current.lines.push(line);
  }
  flush();

  const ids = new Set<string>();
  for (const e of entries) {
    if (ids.has(e.id)) throw new Error(`Duplicate changelog entry: ${e.date} · ${e.title}`);
    ids.add(e.id);
  }
  // Stable sort: same-day entries keep their order in the file.
  return entries
    .map((e, i) => ({ e, i }))
    .sort((a, b) => (a.e.date === b.e.date ? a.i - b.i : a.e.date < b.e.date ? 1 : -1))
    .map(({ e }) => e);
}

/** "29 November 2026" — fixed to UTC and en-GB so the build output doesn't depend on the host. */
export function formatChangelogDate(date: string): string {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
}

/** Markdown → plain text for feed summaries and meta descriptions (links keep their label). */
export function changelogPlainText(markdown: string): string {
  return markdown
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[*_`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** How many entries each page of the site's "What's new" list (changelog/) shows. */
export const CHANGELOG_PAGE_SIZE = 10;

/** Root-relative path of page `page` (1-based) of the "What's new" list: "changelog/", "changelog/page/2/". */
export function changelogPagePath(page: number): string {
  return page <= 1 ? "changelog/" : `changelog/page/${page}/`;
}

/** Splits the entries (newest first) into pages of `pageSize`; always at least one page, possibly empty. */
export function paginateChangelog<T>(entries: T[], pageSize = CHANGELOG_PAGE_SIZE): T[][] {
  if (!Number.isInteger(pageSize) || pageSize < 1) throw new Error(`Invalid changelog page size: ${pageSize}`);
  const pages: T[][] = [];
  for (let i = 0; i < entries.length; i += pageSize) pages.push(entries.slice(i, i + pageSize));
  return pages.length ? pages : [[]];
}

/** Root-relative link to an entry on whichever page of the list holds it, "changelog/page/2/#2026-…". */
export function changelogEntryPath(entries: { id: string }[], id: string, pageSize = CHANGELOG_PAGE_SIZE): string {
  const i = entries.findIndex((e) => e.id === id);
  return `${changelogPagePath(i < 0 ? 1 : Math.floor(i / pageSize) + 1)}#${id}`;
}
