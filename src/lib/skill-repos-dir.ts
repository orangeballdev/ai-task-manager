import path from "path";

/** Where synced skill repositories are cached, one folder per repository. */
export function getSkillReposDir(): string {
  const configured = process.env.SKILL_REPOS_PATH?.trim();
  return path.resolve(/*turbopackIgnore: true*/ configured || path.join(process.cwd(), "data/skill-repos"));
}
