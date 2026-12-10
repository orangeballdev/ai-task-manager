// Browser-side shaping of an upload into Files → Agent tools (pure, unit-tested; no Node
// imports, so client components can use it). What the user picked or dropped — loose files,
// whole folders, or both — becomes one item per top-level name: each loose file is an item, each
// top-level folder is an item holding its whole tree. Every item then gets its own description
// and workload choice, and is posted to POST /api/files/upload?parentId=agent-tools.

export interface PickedFile<F = unknown> {
  file: F;
  /** Path as the browser gave it: "clip.mov", or "bj-kit/scripts/reels/reel_link_av.py" for a folder's file. */
  path: string;
}

export interface UploadItem<F = unknown> {
  name: string;
  isFolder: boolean;
  files: PickedFile<F>[];
}

/** Hidden files and OS clutter in a dropped folder are left out (Agent tools refuses dot-files). */
export function isSkippedUploadPath(path: string): boolean {
  return path.split("/").some((s) => s.startsWith(".") || s === "Thumbs.db" || s === "desktop.ini" || s === "__MACOSX");
}

/** Groups picked files into Agent tools items by top-level name, in first-seen order. */
export function groupAgentToolUploads<F>(picked: PickedFile<F>[]): { items: UploadItem<F>[]; skipped: number } {
  const items = new Map<string, UploadItem<F>>();
  let skipped = 0;
  for (const p of picked) {
    const path = p.path.replace(/\\/g, "/").split("/").filter(Boolean).join("/");
    if (!path || isSkippedUploadPath(path)) { skipped++; continue; }
    const segs = path.split("/");
    const isFolder = segs.length > 1;
    // A loose file and a folder can share a name only if one is renamed; keep them apart.
    const key = `${isFolder ? "d" : "f"}:${segs[0]}`;
    const item = items.get(key) ?? { name: segs[0], isFolder, files: [] };
    item.files.push({ file: p.file, path });
    items.set(key, item);
  }
  return { items: [...items.values()], skipped };
}
