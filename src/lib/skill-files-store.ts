// DB half of a skill's attached files: add, remove and serve them. Used by the /api/skills
// routes and MCP alike, so the limits and the read-only rule for Git skills hold everywhere.
// (The Git sync writes its own rows in skills-sync.ts.)
import fsp from "fs/promises";
import type { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { serveDiskFile } from "@/lib/file-download";
import { claimUpload, getUploadStatus } from "@/lib/local-uploads";
import { contentTypeFor } from "@/lib/storage";
import { checkSkillFileFits, normalizeSkillFilePath, type SkillFileRecord } from "@/lib/skill-files";
import { removeSkillFileBytes, skillFileDiskPath, storeSkillFile } from "@/lib/skill-files-disk";
import { GIT_SKILL_READ_ONLY, isBuiltInSkill, isReadOnlySkill, type SkillRecord } from "@/lib/skills";
import { findSkill, type Db, type SkillResult } from "@/lib/skills-store";

type Fail = Extract<SkillResult<never>, { ok: false }>;
function fail(status: Fail["status"], error: string): Fail {
  return { ok: false, status, error };
}

async function editableSkill(idOrName: string, db: Db): Promise<SkillResult<SkillRecord>> {
  const skill = await findSkill(idOrName, db);
  if (!skill) return fail(404, "Skill not found");
  if (isReadOnlySkill(skill)) return fail(403, `${GIT_SKILL_READ_ONLY} Its attached files are the ones in the same folder.`);
  // Built-in skills are pasted into the prompt, not staged as a folder, so a file has nowhere to go.
  if (isBuiltInSkill(skill)) return fail(403, "Files can't be attached to a built-in skill.");
  return { ok: true, value: skill };
}

/**
 * Attaches a file to a manual skill, replacing the one at the same path. The bytes are a
 * finished chunked upload (`uploadId`, which is consumed) or `text`. `path` defaults to the
 * upload's name.
 */
export async function addSkillFile(
  idOrName: string,
  body: { uploadId?: unknown; text?: unknown; path?: unknown },
  db: Db = prisma,
): Promise<SkillResult<{ file: SkillFileRecord; replaced: boolean }>> {
  const skill = await editableSkill(idOrName, db);
  if (!skill.ok) return skill;
  const { uploadId, text } = body;
  if ((typeof uploadId === "string") === (typeof text === "string")) return fail(400, "Give either 'uploadId' or 'text'.");

  let size: number;
  let defaultName: string | undefined;
  if (typeof uploadId === "string") {
    const upload = await getUploadStatus(uploadId);
    if (!upload) return fail(404, "Upload not found.");
    if (!upload.complete) return fail(409, `The upload isn't finished (${upload.received} of ${upload.size} bytes).`);
    size = upload.size;
    defaultName = upload.name;
  } else {
    size = Buffer.byteLength(text as string, "utf8");
  }

  const path = normalizeSkillFilePath(body.path ?? defaultName);
  if (!path.ok) return fail(400, path.error);
  const files = skill.value.files ?? [];
  const problem = checkSkillFileFits(files, path.value, size);
  if (problem) return fail(400, problem);

  const existing = files.find((f) => f.path === path.value);
  const row: SkillFileRecord = existing ?? (await db.skillFile.create({ data: { skillId: skill.value.id, path: path.value, size } }));
  try {
    await storeSkillFile(row, async (tmp) => {
      if (typeof uploadId === "string") {
        const claimed = await claimUpload(uploadId, tmp);
        if (!claimed.ok) throw new Error(claimed.error);
      } else await fsp.writeFile(tmp, text as string, "utf8");
    });
  } catch (err) {
    if (!existing) await db.skillFile.delete({ where: { id: row.id } }).catch(() => {});
    throw err;
  }
  const file: SkillFileRecord = existing ? await db.skillFile.update({ where: { id: row.id }, data: { size } }) : row;
  return { ok: true, value: { file, replaced: !!existing } };
}

/** One of a skill's files, by id or path. */
export function findSkillFile(skill: SkillRecord, idOrPath: string): SkillFileRecord | null {
  return (skill.files ?? []).find((f) => f.id === idOrPath || f.path === idOrPath) ?? null;
}

export async function removeSkillFile(idOrName: string, idOrPath: string, db: Db = prisma): Promise<SkillResult<{ id: string; path: string }>> {
  const skill = await editableSkill(idOrName, db);
  if (!skill.ok) return skill;
  const file = findSkillFile(skill.value, idOrPath);
  if (!file) return fail(404, "The skill has no such file.");
  await db.skillFile.delete({ where: { id: file.id } });
  await removeSkillFileBytes(file);
  return { ok: true, value: { id: file.id, path: file.path } };
}

/** Streams an attached file; null when there's no such row. */
export async function serveSkillFile(req: NextRequest, id: string, opts: { inline?: boolean } = {}, db: Db = prisma): Promise<NextResponse | null> {
  const file: SkillFileRecord | null = await db.skillFile.findUnique({ where: { id } });
  if (!file) return null;
  const name = file.path.split("/").pop()!;
  return serveDiskFile(req, skillFileDiskPath(file), { name, mimeType: contentTypeFor(name), inline: opts.inline });
}
