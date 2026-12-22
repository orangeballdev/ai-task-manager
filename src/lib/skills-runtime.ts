// Skills Library → task agents, the I/O half (worker only). See "Giving skills to task
// agents" and "Agents changing the Skills Library" in skills.ts for the pure half and why the
// files go where they do.

import fs from "fs/promises";
import path from "path";
import { prisma } from "./db";
import {
  AGENT_SKILLS_DIR,
  SKILL_UPDATES_FILE,
  SKILL_UPDATES_PROCESSED_FILE,
  agentSkillFile,
  buildSkillsPrompt,
  parseSkillUpdateRequests,
  planAgentSkills,
  skillFieldsFromAgentFile,
  type AgentSkill,
} from "./skills";
import { copySkillFile } from "./skill-files-disk";
import { createSkill, findSkill, updateSkill, type Db } from "./skills-store";

export interface StagedSkills {
  skills: AgentSkill[];
  promptSection: string;
  /** Attached files that couldn't be copied, for the task's log. */
  warnings: string[];
}

/**
 * Writes every library skill to `<workspace>/.claude/skills/<dir>/SKILL.md`, with its attached
 * files beside it, and returns the prompt section naming them. The directory is replaced on every run, so a resumed task sees
 * edits made since and never a skill that was deleted. `allowUpdates` adds the instructions
 * for SKILL_UPDATES_FILE (applied after the run by applyRequestedSkillUpdates()).
 */
export async function stageSkillsForTask(workspacePath: string, options: { allowUpdates?: boolean } = {}): Promise<StagedSkills> {
  // Built-in skills (Voice) aren't staged for every task: the Voice skill goes into the prompt
  // of external-communication tasks only (src/lib/voice-store.ts, resolveVoiceForTask()).
  const rows = await prisma.skill.findMany({ where: { builtIn: null }, select: { name: true, description: true, content: true, files: { orderBy: { path: "asc" } } } });
  const skills = planAgentSkills(rows);
  const root = path.join(workspacePath, AGENT_SKILLS_DIR);
  const warnings: string[] = [];
  await fs.rm(root, { recursive: true, force: true });
  for (const skill of skills) {
    const dir = path.join(root, skill.dir);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "SKILL.md"), agentSkillFile(skill), "utf8");
    const missing = new Set<string>();
    for (const file of skill.files) {
      try {
        await copySkillFile(file, dir);
      } catch (err) {
        missing.add(file.id);
        warnings.push(`Couldn't give the agent "${file.path}" from the skill "${skill.name}": ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    // The prompt only names files that are really there.
    skill.files = skill.files.filter((f) => !missing.has(f.id));
  }
  return { warnings, skills, promptSection: buildSkillsPrompt(skills, (s) => path.join(root, s.dir, "SKILL.md"), options) };
}

/**
 * Applies the skill changes an agent listed in SKILL_UPDATES_FILE: an existing manual skill is
 * updated, a new name is created, a Git-sourced skill is refused (skills-store.ts). Called after
 * a successful run; the file is renamed afterwards so a re-run doesn't apply it twice. Every
 * outcome goes to `log`; never throws.
 */
export async function applyRequestedSkillUpdates(
  workspacePath: string,
  log: (message: string) => Promise<void>,
  db: Db = prisma,
): Promise<void> {
  const listPath = path.join(workspacePath, SKILL_UPDATES_FILE);
  let raw: string;
  try {
    raw = await fs.readFile(listPath, "utf8");
  } catch {
    return; // nothing requested
  }
  try {
    const { requests, warnings } = parseSkillUpdateRequests(raw);
    for (const w of warnings) await log(`Skills Library: ${w}`);
    const root = await fs.realpath(workspacePath);
    for (const req of requests) {
      // Resolve symlinks too, so an entry can't read a file outside the workspace.
      const src = await fs.realpath(path.join(workspacePath, req.path)).catch(() => null);
      if (!src || !src.startsWith(root + path.sep)) {
        await log(`Skills Library: couldn't change "${req.skill}": ${req.path} doesn't exist in the workspace.`);
        continue;
      }
      let fields: { description?: string; content: string };
      try {
        fields = skillFieldsFromAgentFile(await fs.readFile(src, "utf8"), req.skill);
      } catch (err) {
        await log(`Skills Library: couldn't read ${req.path} for "${req.skill}": ${err instanceof Error ? err.message : String(err)}.`);
        continue;
      }
      if (!fields.content.trim()) {
        await log(`Skills Library: ${req.path} has no instructions, so "${req.skill}" wasn't changed.`);
        continue;
      }
      const existing = await findSkill(req.skill, db);
      if (existing && existing.content === fields.content && (fields.description === undefined || fields.description === existing.description)) {
        await log(`Skills Library: "${req.skill}" is unchanged.`);
        continue;
      }
      if (!existing && !fields.description) {
        await log(`Skills Library: couldn't add "${req.skill}": a new skill needs a description in its frontmatter.`);
        continue;
      }
      const result = existing
        ? await updateSkill(existing.id, fields, db, { source: "agent", note: "Changed by a task's agent" })
        : await createSkill({ name: req.skill, ...fields }, db);
      await log(
        result.ok
          ? `${existing ? "Updated" : "Added"} skill "${req.skill}" in the Skills Library. Later tasks will be given the new version.`
          : `Skills Library: couldn't ${existing ? "update" : "add"} "${req.skill}": ${result.error}`,
      );
    }
    await fs.rename(listPath, path.join(workspacePath, SKILL_UPDATES_PROCESSED_FILE)).catch(() => {});
  } catch (err) {
    await log(`Warning: failed to apply skill changes: ${err instanceof Error ? err.message : String(err)}`);
  }
}
