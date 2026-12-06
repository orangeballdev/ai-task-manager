import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  centralDirectory,
  crc32,
  dataDescriptor,
  localFileHeader,
  planFolderZip,
  zipFileName,
  zipSafeName,
  type ZipWrittenEntry,
} from "../folder-zip";

describe("planFolderZip", () => {
  const rows = [
    { id: "a", name: "notes.txt", parentId: "root", isFolder: false },
    { id: "b", name: "Sub", parentId: "root", isFolder: true },
    { id: "c", name: "clip.mp4", parentId: "b", isFolder: false },
    { id: "d", name: "Notes.txt", parentId: "root", isFolder: false },
    { id: "e", name: "a/b", parentId: "root", isFolder: false },
    { id: "x", name: "elsewhere.txt", parentId: "other", isFolder: false },
    { id: "f", name: "Empty", parentId: "b", isFolder: true },
  ];

  it("puts everything under the folder's name, depth first, folders ending in /", () => {
    assert.deepEqual(planFolderZip({ id: "root", name: "Shoot" }, rows), [
      { id: "root", path: "Shoot/", isFolder: true },
      { id: "e", path: "Shoot/a_b", isFolder: false },
      { id: "a", path: "Shoot/notes.txt", isFolder: false },
      { id: "d", path: "Shoot/Notes (2).txt", isFolder: false },
      { id: "b", path: "Shoot/Sub/", isFolder: true },
      { id: "c", path: "Shoot/Sub/clip.mp4", isFolder: false },
      { id: "f", path: "Shoot/Sub/Empty/", isFolder: true },
    ]);
  });

  it("survives a cycle", () => {
    const cyclic = [
      { id: "p", name: "P", parentId: "q", isFolder: true },
      { id: "q", name: "Q", parentId: "p", isFolder: true },
    ];
    assert.ok(planFolderZip({ id: "p", name: "P" }, cyclic).length < 10);
  });

  it("makes names safe", () => {
    assert.equal(zipSafeName(".."), "_");
    assert.equal(zipSafeName("  "), "_");
    assert.equal(zipSafeName("x\\y/z"), "x_y_z");
    assert.equal(zipFileName("My/Folder"), "My_Folder.zip");
  });
});

describe("crc32", () => {
  it("matches the standard check value, incrementally too", () => {
    const data = new TextEncoder().encode("123456789");
    assert.equal(crc32(data), 0xcbf43926);
    assert.equal(crc32(data.subarray(4), crc32(data.subarray(0, 4))), 0xcbf43926);
  });
});

/** Builds an archive the way folder-zip-runtime.ts does, from in-memory files. */
function buildZip(items: { path: string; data?: string }[]): Buffer {
  const parts: Uint8Array[] = [];
  const written: ZipWrittenEntry[] = [];
  let offset = 0;
  const date = new Date(2026, 11, 5, 10, 30, 0);
  for (const item of items) {
    const bytes = item.data === undefined ? null : new TextEncoder().encode(item.data);
    const entry: ZipWrittenEntry = { path: item.path, isFolder: !bytes, size: bytes?.length ?? 0, date, crc: 0, written: 0, offset };
    const header = localFileHeader(entry);
    parts.push(header);
    offset += header.length;
    if (bytes) {
      entry.crc = crc32(bytes);
      entry.written = bytes.length;
      parts.push(bytes);
      offset += bytes.length;
      const d = dataDescriptor(entry);
      parts.push(d);
      offset += d.length;
    }
    written.push(entry);
  }
  parts.push(centralDirectory(written, offset));
  return Buffer.concat(parts);
}

/** A minimal reader that walks the central directory and checks each local entry against it. */
function readZip(zip: Buffer): { path: string; data: string | null }[] {
  const eocd = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(eocd >= 0, "has an end record");
  const count = zip.readUInt16LE(eocd + 10);
  let at = zip.readUInt32LE(eocd + 16);
  assert.equal(at + zip.readUInt32LE(eocd + 12), eocd, "central directory ends at the end record");
  const out: { path: string; data: string | null }[] = [];
  for (let i = 0; i < count; i++) {
    assert.equal(zip.readUInt32LE(at), 0x02014b50);
    const crc = zip.readUInt32LE(at + 16);
    const size = zip.readUInt32LE(at + 24);
    const nameLen = zip.readUInt16LE(at + 28);
    const extraLen = zip.readUInt16LE(at + 30);
    const local = zip.readUInt32LE(at + 42);
    const path = zip.toString("utf8", at + 46, at + 46 + nameLen);
    assert.equal(zip.readUInt32LE(local), 0x04034b50);
    assert.equal(zip.toString("utf8", local + 30, local + 30 + zip.readUInt16LE(local + 26)), path);
    const dataStart = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const data = zip.subarray(dataStart, dataStart + size);
    if (path.endsWith("/")) {
      out.push({ path, data: null });
    } else {
      assert.equal(crc32(data), crc, `crc of ${path}`);
      assert.equal(zip.readUInt32LE(dataStart + size), 0x08074b50, "descriptor follows the data");
      out.push({ path, data: data.toString("utf8") });
    }
    at += 46 + nameLen + extraLen;
  }
  return out;
}

describe("ZIP records", () => {
  it("produce an archive whose directory, headers and CRCs agree", () => {
    const zip = buildZip([
      { path: "Shoot/" },
      { path: "Shoot/notes.txt", data: "hello" },
      { path: "Shoot/émoji ✓.md", data: "# ünïcode" },
      { path: "Shoot/empty.txt", data: "" },
    ]);
    assert.deepEqual(readZip(zip), [
      { path: "Shoot/", data: null },
      { path: "Shoot/notes.txt", data: "hello" },
      { path: "Shoot/émoji ✓.md", data: "# ünïcode" },
      { path: "Shoot/empty.txt", data: "" },
    ]);
  });

  it("uses ZIP64 fields for a file of 4 GiB or more", () => {
    const entry: ZipWrittenEntry = { path: "big.mov", isFolder: false, size: 5 * 1024 ** 3, date: new Date(), crc: 1, written: 5 * 1024 ** 3, offset: 0 };
    const header = Buffer.from(localFileHeader(entry));
    assert.equal(header.readUInt32LE(18), 0xffffffff);
    assert.equal(header.readUInt16LE(28), 20, "ZIP64 extra field");
    const descriptor = Buffer.from(dataDescriptor(entry));
    assert.equal(descriptor.length, 24);
    assert.equal(Number(descriptor.readBigUInt64LE(8)), 5 * 1024 ** 3);
    const cd = Buffer.from(centralDirectory([entry], 6 * 1024 ** 3));
    assert.ok(cd.includes(Buffer.from([0x50, 0x4b, 0x06, 0x06])), "ZIP64 end record");
    assert.ok(cd.includes(Buffer.from([0x50, 0x4b, 0x06, 0x07])), "ZIP64 locator");
  });
});
