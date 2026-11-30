// Worker-side helpers shared by plugin runtimes.
import fs from "fs";
import path from "path";
import { parseOutputManifest } from "../lib/output-manifest";
import type { WorkloadRunContext } from "./runtime-types";

function listFiles(dir: string, base = ""): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith(".")) continue;
    const rel = base ? `${base}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...listFiles(path.join(dir, e.name), rel));
    else if (e.isFile()) out.push(rel);
  }
  return out;
}

/** Reads output/manifest.json (if any) and stores the parsed deliverables on Task.outputManifest. */
export async function readOutputManifestInto(ctx: WorkloadRunContext): Promise<void> {
  const outputDir = path.join(ctx.workspacePath, "output");
  const manifestPath = path.join(outputDir, "manifest.json");
  if (!fs.existsSync(manifestPath)) {
    await ctx.log("No output/manifest.json was written — deliverables can't be reviewed file by file.", "system");
    return;
  }
  const parsed = parseOutputManifest(fs.readFileSync(manifestPath, "utf8"), listFiles(outputDir));
  if (!parsed.ok) {
    await ctx.log(parsed.error, "error");
    return;
  }
  for (const w of parsed.warnings) await ctx.log(`manifest.json: ${w}`, "system");
  await ctx.prisma.task.update({
    where: { id: ctx.taskId },
    // A new manifest means new deliverables: earlier per-file decisions no longer apply
    // to files that changed, so reset them.
    data: { outputManifest: JSON.stringify(parsed.manifest), fileReviews: null },
  });
  await ctx.log(`Deliverables: ${parsed.manifest.deliverables.map((d) => `${d.file} (${d.type})`).join(", ") || "none"}`, "system");
}
