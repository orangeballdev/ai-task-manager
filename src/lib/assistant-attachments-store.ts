// Files attached to chat messages — storage half (see src/lib/assistant-attachments.ts).
//
// Bytes live at <ATTACHMENTS_PATH>/assistant/<conversationId>/<attachmentId>, one folder per
// conversation, so deleting a conversation removes its files in one go. Every lookup is
// scoped to the conversation (whose owner the routes have already checked), so an id from
// another conversation — or another user's — is never found.
import fsp from "fs/promises";
import path from "path";
import { prisma } from "./db";
import { getAttachmentsDir } from "./attachments";
import {
  MAX_ATTACHMENTS_PER_CONVERSATION,
  MAX_ATTACHMENTS_PER_MESSAGE,
  checkAttachment,
  checkAttachmentBytes,
  safeAttachmentName,
  type AttachmentInfo,
  type AttachmentKind,
  type LoadedAttachment,
} from "./assistant-attachments";
import type { AssistantAttachment } from "@/generated/prisma/client";

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function assistantAttachmentsDir(): string {
  return path.join(getAttachmentsDir(), "assistant");
}

function conversationDir(conversationId: string): string {
  if (!ID_RE.test(conversationId)) throw new Error("Invalid conversation id");
  return path.join(assistantAttachmentsDir(), conversationId);
}

function attachmentPath(conversationId: string, attachmentId: string): string {
  if (!ID_RE.test(attachmentId)) throw new Error("Invalid attachment id");
  return path.join(conversationDir(conversationId), attachmentId);
}

export function publicAttachment(a: AssistantAttachment): AttachmentInfo & { sent: boolean; createdAt: string } {
  return {
    id: a.id,
    name: a.name,
    mimeType: a.mimeType,
    size: a.size,
    kind: a.kind as AttachmentKind,
    sent: a.sentAt !== null,
    createdAt: a.createdAt.toISOString(),
  };
}

export class AttachmentError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
    this.name = "AttachmentError";
  }
}

/**
 * Validates and stores one file for a conversation. Throws AttachmentError (with the
 * message to show) when the type, size or content isn't accepted, or the conversation
 * already holds MAX_ATTACHMENTS_PER_CONVERSATION files.
 */
export async function saveAttachment(
  conversationId: string,
  userId: string | null,
  file: { name: string; type: string; bytes: Uint8Array },
): Promise<AssistantAttachment> {
  const name = safeAttachmentName(file.name);
  const check = checkAttachment(name, file.type, file.bytes.byteLength);
  if (!check.ok) throw new AttachmentError(check.message, check.message.includes("at most") ? 413 : 400);
  const content = checkAttachmentBytes(name, check.kind, check.mimeType, file.bytes);
  if (!content.ok) throw new AttachmentError(content.message);

  const count = await prisma.assistantAttachment.count({ where: { conversationId } });
  if (count >= MAX_ATTACHMENTS_PER_CONVERSATION) {
    throw new AttachmentError(`A conversation can hold at most ${MAX_ATTACHMENTS_PER_CONVERSATION} files. Start a new chat to attach more.`);
  }

  const row = await prisma.assistantAttachment.create({
    data: { conversationId, createdByUserId: userId, name, mimeType: content.mimeType, kind: content.kind, size: file.bytes.byteLength },
  });
  try {
    await fsp.mkdir(conversationDir(conversationId), { recursive: true });
    await fsp.writeFile(attachmentPath(conversationId, row.id), file.bytes, { mode: 0o600 });
  } catch (err) {
    await prisma.assistantAttachment.delete({ where: { id: row.id } }).catch(() => {});
    throw err;
  }
  return row;
}

export async function listAttachments(conversationId: string): Promise<AssistantAttachment[]> {
  return prisma.assistantAttachment.findMany({ where: { conversationId }, orderBy: { createdAt: "asc" } });
}

export async function findAttachment(conversationId: string, attachmentId: string) {
  return prisma.assistantAttachment.findFirst({ where: { id: attachmentId, conversationId } });
}

export async function readAttachmentBytes(a: Pick<AssistantAttachment, "id" | "conversationId">): Promise<Buffer | null> {
  try {
    return await fsp.readFile(attachmentPath(a.conversationId, a.id));
  } catch {
    return null;
  }
}

/** Removes a file that hasn't been sent yet. Sent files stay: the history refers to them. */
export async function deleteUnsentAttachment(a: AssistantAttachment): Promise<void> {
  if (a.sentAt) throw new AttachmentError("This file was already sent in the conversation and can't be removed.", 409);
  await prisma.assistantAttachment.delete({ where: { id: a.id } });
  await fsp.rm(attachmentPath(a.conversationId, a.id), { force: true }).catch(() => {});
}

/** Deletes a conversation's files from disk (the rows go with the conversation's cascade). */
export async function deleteConversationFiles(conversationId: string): Promise<void> {
  await fsp.rm(conversationDir(conversationId), { recursive: true, force: true }).catch(() => {});
}

/**
 * The files a new message carries: each id must be an unsent attachment of this
 * conversation. Returns them in the order given, or an error message for the user.
 */
export async function claimAttachmentsForMessage(
  conversationId: string,
  ids: unknown,
): Promise<{ ok: true; attachments: AssistantAttachment[] } | { ok: false; message: string }> {
  if (ids === undefined || ids === null) return { ok: true, attachments: [] };
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string" && ID_RE.test(id))) {
    return { ok: false, message: "'attachmentIds' must be a list of attachment ids." };
  }
  const unique = [...new Set(ids as string[])];
  if (unique.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    return { ok: false, message: `A message can carry at most ${MAX_ATTACHMENTS_PER_MESSAGE} files.` };
  }
  if (unique.length === 0) return { ok: true, attachments: [] };
  const rows = await prisma.assistantAttachment.findMany({ where: { conversationId, id: { in: unique } } });
  const byId = new Map<string, AssistantAttachment>(rows.map((r: AssistantAttachment) => [r.id, r]));
  const missing = unique.filter((id) => !byId.has(id));
  if (missing.length) return { ok: false, message: "Some attached files weren't found in this conversation. Attach them again." };
  const sent = rows.filter((r: AssistantAttachment) => r.sentAt);
  if (sent.length) return { ok: false, message: `${sent.map((r: AssistantAttachment) => r.name).join(", ")} was already sent. Attach it again to send it once more.` };
  return { ok: true, attachments: unique.map((id) => byId.get(id)!) };
}

export async function markAttachmentsSent(ids: string[]): Promise<void> {
  if (!ids.length) return;
  await prisma.assistantAttachment.updateMany({ where: { id: { in: ids } }, data: { sentAt: new Date() } });
}

/** Loads the given attachments of one conversation for expandAttachments(); ids from elsewhere are ignored. */
export async function loadAttachments(conversationId: string, ids: string[]): Promise<Map<string, LoadedAttachment>> {
  const out = new Map<string, LoadedAttachment>();
  if (!ids.length) return out;
  const rows = await prisma.assistantAttachment.findMany({ where: { conversationId, id: { in: ids } } });
  for (const r of rows as AssistantAttachment[]) {
    out.set(r.id, { id: r.id, name: r.name, mimeType: r.mimeType, kind: r.kind as AttachmentKind, data: await readAttachmentBytes(r) });
  }
  return out;
}

/** How long a file may sit in a composer unsent before runCleanup() removes it. */
export const UNSENT_ATTACHMENT_TTL_MS = 24 * 60 * 60 * 1000;

/** Removes attachments uploaded but never sent (abandoned composers) after UNSENT_ATTACHMENT_TTL_MS. */
export async function sweepUnsentAttachments(now: number = Date.now()): Promise<number> {
  const stale = await prisma.assistantAttachment.findMany({
    where: { sentAt: null, createdAt: { lt: new Date(now - UNSENT_ATTACHMENT_TTL_MS) } },
  });
  for (const a of stale as AssistantAttachment[]) await deleteUnsentAttachment(a).catch(() => {});
  return stale.length;
}
