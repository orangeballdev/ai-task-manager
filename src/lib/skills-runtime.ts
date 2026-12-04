// Skills Library → task agents, the I/O half (worker only). See "Giving skills to task
// agents" in skills.ts for the pure half and why the files go where they do.

import fs from "fs/promises";
import path from "path";
import { prisma } from "./db";
import { AGENT_SKILLS_DIR, agentSkillFile, buildSkillsPrompt, planAgentSkills, type AgentSkill } from "./skills";

export interface StagedSkills {
  skills: AgentSkill[];
  promptSection: string;
}

/**
 * Writes every library skill to `<workspace>/.claude/skills/<dir>/SKILL.md` and returns the
 * prompt section naming them. The directory is replaced on every run, so a resumed task sees
 * edits made since and never a skill that was deleted.
 */
export async function stageSkillsForTask(workspacePath: string): Promise<StagedSkills> {
  const rows = await prisma.skill.findMany({ select: { name: true, description: true, content: true } });
  const skills = planAgentSkills(rows);
  const root = path.join(workspacePath, AGENT_SKILLS_DIR);
  await fs.rm(root, { recursive: true, force: true });
  for (const skill of skills) {
    const dir = path.join(root, skill.dir);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "SKILL.md"), agentSkillFile(skill), "utf8");
  }
  return { skills, promptSection: buildSkillsPrompt(skills, (s) => path.join(root, s.dir, "SKILL.md")) };
}
