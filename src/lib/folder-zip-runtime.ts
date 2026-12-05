// I/O half of Files → "Download as ZIP" (pure rules in folder-zip.ts): loads a folder's subtree
// and streams it as a ZIP, one file at a time, so large outputs are never read into memory.
import fs from "fs";
import { Readable } from "stream";
import { resolveTaskFilePath } from "./task-files";
import {
  centralDirectory,
  crc32,
  dataDescriptor,
  localFileHeader,
  planFolderZip,
  type ZipTreeRow,
  type ZipWrittenEntry,
} from "./folder-zip";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Prisma client (or a telemetry-wrapped one)
type PrismaLike = any;

type Row = ZipTreeRow & { updatedAt: Date };

/** Every row under `rootId`, loaded level by level. */
async function loadSubtree(prisma: PrismaLike, rootId: string): Promise<Row[]> {
  const rows: Row[] = [];
  let level = [rootId];
  for (let depth = 0; level.length && depth <= 64; depth++) {
    const kids: Row[] = await prisma.file.findMany({
      where: { parentId: { in: level } },
      select: { id: true, name: true, parentId: true, isFolder: true, updatedAt: true },
    });
    rows.push(...kids);
    level = kids.filter((k) => k.isFolder).map((k) => k.id);
  }
  return rows;
}

/** A file row's bytes: one chunk for content/blob, a disk stream for diskPath files. */
async function openFile(prisma: PrismaLike, id: string): Promise<{ size: number; chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array> } | null> {
  const file = await prisma.file.findUnique({ where: { id }, select: { content: true, blob: true, diskPath: true } });
  if (!file) return null;
  if (file.diskPath) {
    const abs = resolveTaskFilePath(file.diskPath);
    const stat = await fs.promises.stat(abs).catch(() => null);
    if (!stat?.isFile()) return null;
    return { size: stat.size, chunks: fs.createReadStream(abs) };
  }
  const bytes = file.blob ? Buffer.from(file.blob) : Buffer.from(file.content ?? "", "utf-8");
  return { size: bytes.length, chunks: [bytes] };
}

/**
 * Streams the folder `root` (and everything in it) as a ZIP. Files whose bytes are missing
 * (a diskPath file gone from disk) are left out rather than failing the whole download.
 * Returns the ids of the files included, for "Last accessed", once the stream has finished.
 */
export function streamFolderZip(
  prisma: PrismaLike,
  root: { id: string; name: string; updatedAt: Date },
  onDone?: (fileIds: string[]) => void,
): ReadableStream<Uint8Array> {
  async function* generate(): AsyncGenerator<Uint8Array> {
    const rows = await loadSubtree(prisma, root.id);
    const dates = new Map<string, Date>(rows.map((r) => [r.id, r.updatedAt]));
    dates.set(root.id, root.updatedAt);
    const plan = planFolderZip(root, rows);
    const written: ZipWrittenEntry[] = [];
    const included: string[] = [];
    let offset = 0;

    for (const item of plan) {
      const date = dates.get(item.id) ?? new Date();
      if (item.isFolder) {
        const entry: ZipWrittenEntry = { path: item.path, isFolder: true, size: 0, date, crc: 0, written: 0, offset };
        const header = localFileHeader(entry);
        yield header;
        offset += header.length;
        written.push(entry);
        continue;
      }
      const file = await openFile(prisma, item.id);
      if (!file) continue;
      const entry: ZipWrittenEntry = { path: item.path, isFolder: false, size: file.size, date, crc: 0, written: 0, offset };
      const header = localFileHeader(entry);
      yield header;
      offset += header.length;
      for await (const chunk of file.chunks) {
        const bytes = chunk instanceof Uint8Array ? chunk : Buffer.from(chunk);
        entry.crc = crc32(bytes, entry.crc);
        entry.written += bytes.length;
        yield bytes;
      }
      offset += entry.written;
      const descriptor = dataDescriptor(entry);
      yield descriptor;
      offset += descriptor.length;
      written.push(entry);
      included.push(item.id);
    }
    yield centralDirectory(written, offset);
    onDone?.(included);
  }
  return Readable.toWeb(Readable.from(generate())) as unknown as ReadableStream<Uint8Array>;
}
