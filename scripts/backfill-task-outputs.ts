// Publishes the output/ files of finished `result` / `repository` tasks that ran before every
// output type published its output/ folder (those runs left their files in the workspace but
// never in Files → Task outputs). Run on the worker host (or in its container), with access to
// the database and the /workspaces volume:
//
//   npx tsx scripts/backfill-task-outputs.ts                 # dry run: list candidate tasks
//   npx tsx scripts/backfill-task-outputs.ts --apply         # publish every candidate
//   npx tsx scripts/backfill-task-outputs.ts --apply <taskId> [<taskId> …]   # only these
//
// A task qualifies when it's finished, has no files in Files yet and still has files in its
// workspace output/ (needsOutputBackfill()). Its storage settings are honoured exactly as the
// worker does, and each publish adds the usual summary line to the task's Activity log.
// Re-running is safe: a task that already has output in Files is skipped.
import "dotenv/config";
import fs from "fs";
import path from "path";
import { prisma } from "../src/lib/db";
import { getWorkspacePath } from "../src/lib/workspace";
import { readStoredStorageSpec } from "../src/lib/storage";
import { uploadStorageOutputs, saveOutputDirToFiles } from "../src/lib/storage-runtime";
import { hasOutputFiles, needsOutputBackfill, publishTaskOutputs } from "../src/lib/output-publish";

async function main() {
  const args = process.argv.slice(2);
  const apply = args.includes("--apply");
  const ids = args.filter((a) => !a.startsWith("--"));

  const tasks = await prisma.task.findMany({
    where: {
      ...(ids.length > 0 ? { id: { in: ids } } : {}),
      outputType: { in: ["result", "repository"] },
      status: { in: ["completed", "no_changes", "failed", "killed", "timedout"] },
    },
    select: { id: true, title: true, status: true, outputType: true, storageInputs: true, storageOutput: true },
  });

  let candidates = 0;
  let published = 0;
  for (const task of tasks) {
    const outputDir = path.join(getWorkspacePath(task.id), "output");
    const savedFileCount = await prisma.file.count({ where: { taskId: task.id } });
    const isRepoCheckout = fs.existsSync(path.join(outputDir, ".git"));
    if (isRepoCheckout || !needsOutputBackfill({ ...task, savedFileCount, hasOutputFiles: hasOutputFiles(outputDir) })) continue;
    candidates++;
    console.log(`${apply ? "Publishing" : "Would publish"}: ${task.id} (${task.outputType}, ${task.status}) ${task.title}`);
    if (!apply) continue;
    const res = await publishTaskOutputs(
      {
        prisma,
        taskId: task.id,
        title: task.title,
        workspacePath: getWorkspacePath(task.id),
        output: readStoredStorageSpec(task).output,
        incidental: true,
        log: async (content, level = "system") => {
          await prisma.taskLog.create({ data: { taskId: task.id, content, level } });
        },
      },
      { upload: uploadStorageOutputs, save: saveOutputDirToFiles },
    );
    if (res.ok) published++;
    console.log(`  ${res.ok ? "ok" : "error"}: ${res.saved} saved to Files, ${res.uploaded} uploaded${res.folderName ? ` → "${res.folderName}"` : ""}${res.error ? ` (${res.error})` : ""}`);
  }
  for (const id of ids) {
    if (!tasks.some((t: { id: string }) => t.id === id)) console.log(`Skipped ${id}: not a finished result/repository task.`);
  }
  console.log(apply
    ? `Published output for ${published} of ${candidates} task(s).`
    : `${candidates} task(s) to backfill. Re-run with --apply to publish them.`);
  await prisma.$disconnect();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
