// Sorting for the Files views: click a list-view column header to sort by it (again to
// reverse), like Finder. Folders stay above files, and the virtual root folders ("Task
// outputs", "Agent tools") stay first. Pure, unit-tested.
import { getFileKindLabel } from "@/lib/file-kinds";

export type FileSortKey = "name" | "modified" | "accessed" | "size" | "kind";
export interface FileSort {
  key: FileSortKey;
  dir: "asc" | "desc";
}

export interface SortableEntry {
  name: string;
  isFolder: boolean;
  size?: number | null;
  updatedAt?: string | null;
  /** When a user or agent last accessed it (src/lib/file-access.ts); null = never recorded. */
  lastAccessedAt?: string | null;
  mimeType?: string | null;
  virtual?: boolean;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** Clicking `key`: sort by it ascending (dates and sizes newest/largest first), or reverse it. */
export function nextFileSort(current: FileSort | null, key: FileSortKey): FileSort {
  if (current?.key === key) return { key, dir: current.dir === "asc" ? "desc" : "asc" };
  return { key, dir: key === "modified" || key === "accessed" || key === "size" ? "desc" : "asc" };
}

export function parseFileSort(raw: string | null): FileSort | null {
  if (!raw) return null;
  const [key, dir] = raw.split(":");
  if ((key === "name" || key === "modified" || key === "accessed" || key === "size" || key === "kind") && (dir === "asc" || dir === "desc")) {
    return { key, dir };
  }
  return null;
}

/** `entries` sorted by `sort`; unchanged order (a copy) when there is none. */
export function sortFileEntries<T extends SortableEntry>(entries: T[], sort: FileSort | null): T[] {
  if (!sort) return entries;
  const sign = sort.dir === "asc" ? 1 : -1;
  const byName = (a: T, b: T) => collator.compare(a.name, b.name);
  const compare = (a: T, b: T): number => {
    switch (sort.key) {
      case "name":
        return byName(a, b);
      case "modified":
        return (Date.parse(a.updatedAt ?? "") || 0) - (Date.parse(b.updatedAt ?? "") || 0) || byName(a, b);
      case "accessed":
        return (Date.parse(a.lastAccessedAt ?? "") || 0) - (Date.parse(b.lastAccessedAt ?? "") || 0) || byName(a, b);
      case "size":
        return (a.size ?? 0) - (b.size ?? 0) || byName(a, b);
      case "kind":
        return collator.compare(kindOf(a), kindOf(b)) || byName(a, b);
    }
  };
  return [...entries].sort((a, b) => {
    if (!!a.virtual !== !!b.virtual) return a.virtual ? -1 : 1;
    if (a.isFolder !== b.isFolder) return a.isFolder ? -1 : 1;
    return sign * compare(a, b);
  });
}

function kindOf(e: SortableEntry): string {
  return getFileKindLabel({ name: e.name, isFolder: e.isFolder, mimeType: e.mimeType });
}
