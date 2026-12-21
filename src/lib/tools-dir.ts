// Where downloaded plugin components live (Settings → Plugins → Download): `TOOLS_PATH`
// (docker-compose and the Helm chart point it at the data volume, so downloads survive image
// updates), falling back to `<cwd>/data/tools` for a bare-metal `npm run worker`.
import path from "path";

export function getToolsDir(): string {
  const configured = process.env.TOOLS_PATH?.trim();
  return path.resolve(/*turbopackIgnore: true*/ configured || path.join(process.cwd(), "data/tools"));
}

/** Where an approved agent tool request's `file` lands (the worker's CTM_AGENT_FILES_DIR). */
export function agentFileDiskPath(name: string): string {
  return path.join(getToolsDir(), "agent-packages", "files", name);
}
