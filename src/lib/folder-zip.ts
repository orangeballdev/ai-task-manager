// Pure half of Files → "Download as ZIP" (I/O in folder-zip-runtime.ts): which entries a folder's
// ZIP holds, and the bytes of a streaming ZIP archive around them. Entries are stored (no
// compression: most of what lands in Files is media that doesn't shrink) with a data descriptor
// after each file, so a file's CRC is worked out while it streams and nothing is held in memory.
// ZIP64 records are added only when a size, offset or entry count needs them.

export interface ZipTreeRow {
  id: string;
  name: string;
  parentId: string | null;
  isFolder: boolean;
}

export interface ZipPlanEntry {
  id: string;
  /** Path inside the archive; folders end in "/". */
  path: string;
  isFolder: boolean;
}

const MAX_DEPTH = 64;

/** A name safe to use as one path segment inside the archive. */
export function zipSafeName(name: string): string {
  const cleaned = name.replace(/[/\\]/g, "_").replace(/[\u0000-\u001f]/g, "").trim();
  if (!cleaned || cleaned === "." || cleaned === "..") return "_";
  return cleaned;
}

/** `name`, or `name (2)`, `name (3)`, … (before the extension) when a sibling already took it. */
function uniqueName(name: string, isFolder: boolean, taken: Set<string>): string {
  let candidate = name;
  let n = 2;
  while (taken.has(candidate.toLowerCase())) {
    const dot = isFolder ? -1 : name.lastIndexOf(".");
    candidate = dot > 0 ? `${name.slice(0, dot)} (${n})${name.slice(dot)}` : `${name} (${n})`;
    n++;
  }
  taken.add(candidate.toLowerCase());
  return candidate;
}

/**
 * Every entry of the folder `root`'s ZIP, depth first, all under a top-level folder named after
 * it (`Root/`, `Root/a.txt`, `Root/sub/`, …). Names are made safe and siblings that would clash
 * (same name, ignoring case) get a ` (2)` suffix.
 */
export function planFolderZip(root: { id: string; name: string }, rows: ZipTreeRow[]): ZipPlanEntry[] {
  const children = new Map<string, ZipTreeRow[]>();
  for (const row of rows) {
    if (!row.parentId) continue;
    const list = children.get(row.parentId) ?? [];
    list.push(row);
    children.set(row.parentId, list);
  }
  const out: ZipPlanEntry[] = [];
  const seen = new Set<string>();
  const walk = (id: string, prefix: string, depth: number) => {
    if (depth > MAX_DEPTH || seen.has(id)) return;
    seen.add(id);
    const taken = new Set<string>();
    const kids = [...(children.get(id) ?? [])].sort((a, b) => a.name.localeCompare(b.name));
    for (const kid of kids) {
      const name = uniqueName(zipSafeName(kid.name), kid.isFolder, taken);
      if (kid.isFolder) {
        out.push({ id: kid.id, path: `${prefix}${name}/`, isFolder: true });
        walk(kid.id, `${prefix}${name}/`, depth + 1);
      } else {
        out.push({ id: kid.id, path: `${prefix}${name}`, isFolder: false });
      }
    }
  };
  const rootName = zipSafeName(root.name);
  out.push({ id: root.id, path: `${rootName}/`, isFolder: true });
  walk(root.id, `${rootName}/`, 0);
  return out;
}

/** The download's file name: the folder's name + `.zip`. */
export function zipFileName(folderName: string): string {
  return `${zipSafeName(folderName)}.zip`;
}

// ── CRC-32 ──────────────────────────────────────────────────────────────────────────────────

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** CRC-32 of `data`, continuing from `crc` (the previous chunk's result; 0 to start). */
export function crc32(data: Uint8Array, crc = 0): number {
  let c = (crc ^ 0xffffffff) >>> 0;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ── Records ─────────────────────────────────────────────────────────────────────────────────

const MAX32 = 0xffffffff;
const MAX16 = 0xffff;
const FLAG_DATA_DESCRIPTOR = 0x0008;
const FLAG_UTF8 = 0x0800;
const VERSION_DEFAULT = 20;
const VERSION_ZIP64 = 45;
/** "Made by" Unix, spec 4.5, so the external attributes carry Unix modes. */
const MADE_BY = (3 << 8) | VERSION_ZIP64;

export interface ZipEntryHeader {
  path: string;
  isFolder: boolean;
  /** The size we expect to stream: decides up front whether the entry needs ZIP64 sizes. */
  size: number;
  date: Date;
}

export interface ZipWrittenEntry extends ZipEntryHeader {
  crc: number;
  /** Bytes actually written. */
  written: number;
  /** Offset of the entry's local header in the archive. */
  offset: number;
}

/** Whether an entry's sizes need ZIP64 fields (decided from the expected size, before streaming). */
export function needsZip64Size(size: number): boolean {
  return size >= MAX32;
}

function dosDateTime(date: Date): { time: number; date: number } {
  const year = date.getFullYear();
  if (year < 1980) return { time: 0, date: (0 << 9) | (1 << 5) | 1 };
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    date: (Math.min(year - 1980, 127) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

function writeU64(view: DataView, at: number, value: number) {
  view.setUint32(at, value % 0x100000000, true);
  view.setUint32(at + 4, Math.floor(value / 0x100000000), true);
}

function flagsFor(entry: ZipEntryHeader): number {
  return entry.isFolder ? FLAG_UTF8 : FLAG_UTF8 | FLAG_DATA_DESCRIPTOR;
}

/** The local file header written before an entry's bytes. CRC and sizes follow in the descriptor. */
export function localFileHeader(entry: ZipEntryHeader): Uint8Array {
  const name = new TextEncoder().encode(entry.path);
  const zip64 = !entry.isFolder && needsZip64Size(entry.size);
  const extraLen = zip64 ? 20 : 0;
  const buf = new Uint8Array(30 + name.length + extraLen);
  const v = new DataView(buf.buffer);
  const { time, date } = dosDateTime(entry.date);
  v.setUint32(0, 0x04034b50, true);
  v.setUint16(4, zip64 ? VERSION_ZIP64 : VERSION_DEFAULT, true);
  v.setUint16(6, flagsFor(entry), true);
  v.setUint16(8, 0, true); // stored
  v.setUint16(10, time, true);
  v.setUint16(12, date, true);
  // CRC 0 at 14; sizes are 0 (or 0xFFFFFFFF pointing at the ZIP64 extra) — the descriptor has them.
  v.setUint32(18, zip64 ? MAX32 : 0, true);
  v.setUint32(22, zip64 ? MAX32 : 0, true);
  v.setUint16(26, name.length, true);
  v.setUint16(28, extraLen, true);
  buf.set(name, 30);
  if (zip64) {
    const at = 30 + name.length;
    v.setUint16(at, 0x0001, true);
    v.setUint16(at + 2, 16, true);
    // Both 8-byte sizes stay 0 here.
  }
  return buf;
}

/** The data descriptor written after a file's bytes (8-byte sizes when its header used ZIP64). */
export function dataDescriptor(entry: ZipWrittenEntry): Uint8Array {
  const zip64 = needsZip64Size(entry.size);
  const buf = new Uint8Array(zip64 ? 24 : 16);
  const v = new DataView(buf.buffer);
  v.setUint32(0, 0x08074b50, true);
  v.setUint32(4, entry.crc, true);
  if (zip64) {
    writeU64(v, 8, entry.written);
    writeU64(v, 16, entry.written);
  } else {
    v.setUint32(8, entry.written, true);
    v.setUint32(12, entry.written, true);
  }
  return buf;
}

/** The central directory and end records, given every written entry and where the directory starts. */
export function centralDirectory(entries: ZipWrittenEntry[], cdOffset: number): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const entry of entries) {
    const name = new TextEncoder().encode(entry.path);
    const bigSize = entry.written >= MAX32;
    const bigOffset = entry.offset >= MAX32;
    const extraFields = (bigSize ? 2 : 0) + (bigOffset ? 1 : 0);
    const extraLen = extraFields ? 4 + extraFields * 8 : 0;
    const buf = new Uint8Array(46 + name.length + extraLen);
    const v = new DataView(buf.buffer);
    const { time, date } = dosDateTime(entry.date);
    const zip64 = extraFields > 0 || (!entry.isFolder && needsZip64Size(entry.size));
    v.setUint32(0, 0x02014b50, true);
    v.setUint16(4, MADE_BY, true);
    v.setUint16(6, zip64 ? VERSION_ZIP64 : VERSION_DEFAULT, true);
    v.setUint16(8, flagsFor(entry), true);
    v.setUint16(10, 0, true);
    v.setUint16(12, time, true);
    v.setUint16(14, date, true);
    v.setUint32(16, entry.crc, true);
    v.setUint32(20, bigSize ? MAX32 : entry.written, true);
    v.setUint32(24, bigSize ? MAX32 : entry.written, true);
    v.setUint16(28, name.length, true);
    v.setUint16(30, extraLen, true);
    // comment length, disk number, internal attributes: 0
    v.setUint32(38, entry.isFolder ? ((0o40755 << 16) | 0x10) >>> 0 : (0o100644 << 16) >>> 0, true);
    v.setUint32(42, bigOffset ? MAX32 : entry.offset, true);
    buf.set(name, 46);
    if (extraFields) {
      let at = 46 + name.length;
      v.setUint16(at, 0x0001, true);
      v.setUint16(at + 2, extraFields * 8, true);
      at += 4;
      if (bigSize) {
        writeU64(v, at, entry.written);
        writeU64(v, at + 8, entry.written);
        at += 16;
      }
      if (bigOffset) writeU64(v, at, entry.offset);
    }
    parts.push(buf);
  }
  const cdSize = parts.reduce((n, p) => n + p.length, 0);
  const needZip64End = entries.length >= MAX16 || cdOffset >= MAX32 || cdSize >= MAX32;
  if (needZip64End) {
    const zip64EndOffset = cdOffset + cdSize;
    const rec = new Uint8Array(56);
    const r = new DataView(rec.buffer);
    r.setUint32(0, 0x06064b50, true);
    writeU64(r, 4, 44);
    r.setUint16(12, MADE_BY, true);
    r.setUint16(14, VERSION_ZIP64, true);
    // disk numbers at 16 and 20: 0
    writeU64(r, 24, entries.length);
    writeU64(r, 32, entries.length);
    writeU64(r, 40, cdSize);
    writeU64(r, 48, cdOffset);
    parts.push(rec);
    const loc = new Uint8Array(20);
    const l = new DataView(loc.buffer);
    l.setUint32(0, 0x07064b50, true);
    l.setUint32(4, 0, true);
    writeU64(l, 8, zip64EndOffset);
    l.setUint32(16, 1, true);
    parts.push(loc);
  }
  const end = new Uint8Array(22);
  const e = new DataView(end.buffer);
  e.setUint32(0, 0x06054b50, true);
  e.setUint16(8, Math.min(entries.length, MAX16), true);
  e.setUint16(10, Math.min(entries.length, MAX16), true);
  e.setUint32(12, Math.min(cdSize, MAX32), true);
  e.setUint32(16, Math.min(cdOffset, MAX32), true);
  parts.push(end);

  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
