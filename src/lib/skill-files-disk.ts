// Disk half of a skill's attached files (rules: skill-files.ts, DB: skill-files-store.ts). The
// bytes are under the attachments dir, which the app and the worker share, named by row id so a
// user-chosen path never touches the store.
import { createHash } from "crypto";
import fs from "fs";
import fsp from "fs/promises";
import path from "path";
import { getAttachmentsDir } from "./attachments";
import type { SkillFileRecord } from "./skill-files";

type FileRef = Pick<SkillFileRecord, "id" | "skillId">;

function skillFilesDir(skillId: string): string {
  return path.join(getAttachmentsDir(), "skills", skillId);
}

/** Absolute path of an attached file's bytes. */
export function skillFileDiskPath(file: FileRef): string {
  return path.join(skillFilesDir(file.skillId), file.id);
}

/**
 * Stores a file's bytes: `write` puts them at a temporary path, which then replaces the old
 * ones in one step, so a run copying the file never reads half of it.
 */
export async function storeSkillFile(file: FileRef, write: (tmp: string) => Promise<void>): Promise<void> {
  const dest = skillFileDiskPath(file);
  const tmp = `${dest}.saving-${process.pid}-${Date.now()}`;
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  try {
    await write(tmp);
    await fsp.rename(tmp, dest);
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

export function storeSkillFileCopy(file: FileRef, src: string): Promise<void> {
  return storeSkillFile(file, (tmp) => fsp.copyFile(src, tmp));
}

/** Copies an attached file to its path under `skillDir` (the staged skill's folder). */
export async function copySkillFile(file: SkillFileRecord, skillDir: string): Promise<void> {
  const dest = path.join(skillDir, ...file.path.split("/"));
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  // A clone where the filesystem can do it: every run copies the whole library.
  await fsp.copyFile(skillFileDiskPath(file), dest, fs.constants.COPYFILE_FICLONE);
  await fsp.chmod(dest, file.executable ? 0o755 : 0o644);
}

// The row is gone by the time these run, so a failure only leaves unused bytes behind.
export async function removeSkillFileBytes(file: FileRef): Promise<void> {
  await fsp.rm(skillFileDiskPath(file), { force: true }).catch((err) => console.error("Couldn't remove a skill's file:", err));
}

export async function removeSkillFilesDir(skillId: string): Promise<void> {
  await fsp.rm(skillFilesDir(skillId), { recursive: true, force: true }).catch((err) => console.error("Couldn't remove a skill's files:", err));
}

export async function hashFile(p: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(p)) hash.update(chunk);
  return hash.digest("hex");
}
