// I/O half of per-account SSH keys (pure half: src/lib/ssh-keys.ts). Keys live in
// UserSshKey rows; when git needs them they're written to files only the worker's user
// can read, at stable paths (one per key), so concurrent tasks share a file instead of
// leaking a new temp file per clone.
import fs from "fs/promises";
import os from "os";
import path from "path";
import { prisma } from "@/lib/db";
import { normalizePrivateKey } from "./ssh-keys";

/** What the API returns for a key: never the private half. */
export interface SshKeyView {
  id: string;
  name: string;
  keyType: string;
  publicKey: string;
  fingerprint: string;
  createdAt: Date;
  lastUsedAt: Date | null;
}

export const SSH_KEY_VIEW_SELECT = {
  id: true,
  name: true,
  keyType: true,
  publicKey: true,
  fingerprint: true,
  createdAt: true,
  lastUsedAt: true,
} as const;

export async function listSshKeys(userId: string): Promise<SshKeyView[]> {
  return prisma.userSshKey.findMany({ where: { userId }, select: SSH_KEY_VIEW_SELECT, orderBy: { createdAt: "asc" } });
}

/** Links followed to find a task's owner: subtask → parent, instance → template, follow-up → source. */
const OWNER_LINK_DEPTH = 8;

/**
 * The account whose SSH keys a task uses: its own createdByUserId, or the first one found
 * walking up parent / recurring template / source task links (subtasks, recurring
 * instances, validation and hail-mary tasks are created by the worker without one).
 */
export async function resolveTaskOwnerId(taskId: string): Promise<string | null> {
  let id: string | null = taskId;
  const seen = new Set<string>();
  for (let i = 0; id && i < OWNER_LINK_DEPTH && !seen.has(id); i++) {
    seen.add(id);
    const t: {
      createdByUserId: string | null;
      parentTaskId: string | null;
      recurringTemplateId: string | null;
      sourceTaskId: string | null;
    } | null = await prisma.task.findUnique({
      where: { id },
      select: { createdByUserId: true, parentTaskId: true, recurringTemplateId: true, sourceTaskId: true },
    });
    if (!t) return null;
    if (t.createdByUserId) return t.createdByUserId;
    id = t.parentTaskId ?? t.recurringTemplateId ?? t.sourceTaskId;
  }
  return null;
}

function keyDir(): string {
  return path.join(os.tmpdir(), "ctm-ssh");
}

/** Writes `content` to `file` (0600) atomically, skipping the write when it's unchanged. */
async function writeKeyFile(file: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const existing = await fs.readFile(file, "utf8").catch(() => null);
  if (existing === content) return;
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, content, { mode: 0o600 });
  await fs.rename(tmp, file);
}

/**
 * Writes the account's keys to disk and returns their paths, oldest key first. Marks
 * them used. Returns [] when the account has none (or doesn't exist any more).
 */
export async function materializeUserSshKeys(userId: string): Promise<string[]> {
  const keys = await prisma.userSshKey.findMany({
    where: { userId },
    select: { id: true, privateKey: true },
    orderBy: { createdAt: "asc" },
  });
  const paths: string[] = [];
  for (const k of keys) {
    const file = userKeyFile(userId, k.id);
    await writeKeyFile(file, normalizePrivateKey(k.privateKey));
    paths.push(file);
  }
  // Drop files of keys deleted since (the app and worker may be separate containers, so
  // the delete route can't always remove the worker's copy itself).
  const dir = path.join(keyDir(), "users", userId.replace(/[^\w-]/g, ""));
  const keep = new Set(paths.map((p) => path.basename(p)));
  for (const f of await fs.readdir(dir).catch(() => [] as string[])) {
    if (!keep.has(f) && !f.endsWith(".tmp")) await fs.rm(path.join(dir, f), { force: true }).catch(() => {});
  }
  if (keys.length > 0) {
    prisma.userSshKey
      .updateMany({ where: { userId }, data: { lastUsedAt: new Date() } })
      .catch(() => {});
  }
  return paths;
}

/** The shared key from Settings → Git (git_ssh_key), for tasks whose owner has no keys. */
export async function materializeSharedSshKey(value: string): Promise<string> {
  const file = path.join(keyDir(), "shared", "git_ssh_key");
  await writeKeyFile(file, normalizePrivateKey(value));
  return file;
}

function userKeyFile(userId: string, keyId: string): string {
  return path.join(keyDir(), "users", userId.replace(/[^\w-]/g, ""), keyId.replace(/[^\w-]/g, ""));
}

/** Removes a deleted key's file so it stops working at once. */
export async function removeUserSshKeyFile(userId: string, keyId: string): Promise<void> {
  await fs.rm(userKeyFile(userId, keyId), { force: true }).catch(() => {});
}
