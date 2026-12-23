/**
 * Publishing a task's `output/` folder (Files → Task outputs, and/or the remote bucket picked in
 * the task's storage settings) at the end of a run — *every* run, not only successful ones.
 *
 * It used to happen only on success, so a task that was cancelled, failed, timed out or got
 * interrupted lost whatever the agent had already written to output/ from the user's view (task
 * cmxtpefn9000201mvo8hqc9cm: a finished HTML guide sat in output/ and never reached Files because
 * the task was cancelled while waiting on a hung background job).
 *
 * - `final` (the run completed): saved as the task's next version (output-versions.ts). The remote upload goes first and an
 *   upload that doesn't land fails the task (`ok: false`), in which case nothing is saved locally.
 * - `partial` (anything else): best effort. The remote copy and the local copy are each tried,
 *   failures are logged and returned but never thrown, so they can't mask the run's real status.
 *   Both are marked pending, and the task's next publish replaces them in place rather than
 *   adding another version (see saveOutputDirToFiles() / uploadStorageOutputs()).
 *
 * The storage mode is honoured on both paths: "local" saves everything to Files, "remote"
 * uploads everything and keeps only small sidecars in Files, "both" does both.
 *
 * Every output type publishes, not only file/design/video: a `result` (or `repository`) task whose
 * agent wrote files to output/ gets them in Files too, alongside its inline answer. Those tasks
 * pass `incidental`, so a run that wrote nothing to output/ stays silent and a publish problem is
 * reported without failing the run (task cmxtpefn9000201mvo8hqc9cm, a `result` task, completed
 * twice with an 11 MB HTML + PDF guide in output/ that never reached Files, because the worker
 * only published for file-based output types).
 *
 * Each publish ends with one summary line in the task log (how many files, where they went, any
 * errors), so missing output can be diagnosed from the log alone.
 *
 * The I/O is injected (`deps`), so this module is unit-tested without S3 or a database; the
 * worker passes uploadStorageOutputs() and saveOutputDirToFiles() from storage-runtime.ts.
 */
import fs from "fs";
import path from "path";
import type { StorageOutputMode, StorageOutputSpec } from "./storage";

export type PublishLog = (message: string, level?: "info" | "system" | "error") => Promise<void>;

export interface PublishDeps {
  upload: (opts: {
    prisma: unknown;
    taskId: string;
    title: string;
    workspacePath: string;
    output: StorageOutputSpec;
    log: PublishLog;
    partial?: boolean;
  }) => Promise<{ ok: true; manifest: { files: unknown[]; version?: number } } | { ok: false; error: string }>;
  save: (opts: {
    prisma: unknown;
    taskId: string;
    title: string;
    outputDir: string;
    mode: StorageOutputMode;
    log: PublishLog;
    partial?: boolean;
    /** The version the remote upload used, so both copies carry the same number. */
    version?: number;
  }) => Promise<{ saved: number; errors: number; folderName?: string | null }>;
}

export interface PublishResult {
  /** False when something didn't land. For a final publish this fails the task. */
  ok: boolean;
  /** Files saved into Files. */
  saved: number;
  /** Files uploaded to the remote bucket. */
  uploaded: number;
  /** What went wrong, when `ok` is false. */
  error?: string;
  /** The Files → Task outputs folder this publish saved into ("Task title/v2"), when it saved anything. */
  folderName?: string;
}

/** True when `dir` holds at least one non-hidden file, at any depth. */
export function hasOutputFiles(dir: string): boolean {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    if (entry.isFile()) return true;
    if (entry.isDirectory() && hasOutputFiles(path.join(dir, entry.name))) return true;
  }
  return false;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function publishTaskOutputs(
  opts: {
    prisma: unknown;
    taskId: string;
    title: string;
    workspacePath: string;
    output: StorageOutputSpec;
    log: PublishLog;
    /** The run didn't complete (failed, cancelled, timed out, interrupted). */
    partial?: boolean;
    /**
     * Files aren't this task's main deliverable (`result`/`repository` output types): skip
     * quietly when output/ holds no files. Only the caller decides whether a failure matters.
     */
    incidental?: boolean;
  },
  deps: PublishDeps,
): Promise<PublishResult> {
  const { prisma, taskId, title, workspacePath, output, log } = opts;
  const partial = Boolean(opts.partial);
  const outputDir = path.join(workspacePath, "output");
  const result: PublishResult = { ok: true, saved: 0, uploaded: 0 };
  const errors: string[] = [];

  // Logging must never be what breaks a publish (or the caller) either.
  const safeLog: PublishLog = async (m, level) => {
    try { await log(m, level); } catch { /* ignore */ }
  };

  const summarize = async () => {
    const where: string[] = [];
    if (result.saved > 0) where.push(`${result.saved} to Files → Task outputs${result.folderName ? ` → "${result.folderName}"` : ""}`);
    if (result.uploaded > 0) where.push(`${result.uploaded} to remote storage`);
    const what = where.length > 0 ? `Published output files: ${where.join(", ")}` : "No output files were published";
    const tail = errors.length > 0 ? `. Errors: ${errors.join("; ")}` : ".";
    await safeLog(`${what}${partial ? " (partial run)" : ""}${tail}`, errors.length > 0 ? "error" : "system");
  };

  try {
    // Nothing to publish for a task whose deliverable isn't files: stay quiet.
    if (opts.incidental && !hasOutputFiles(outputDir)) return result;
    // A repo cloned under the alias "output" isn't output files.
    if (opts.incidental && fs.existsSync(path.join(outputDir, ".git"))) return result;
    if (!fs.existsSync(outputDir)) {
      if (!partial) await safeLog("Output directory not found, no files were produced.", "system");
      return result;
    }
    // An unfinished run with nothing in output/ is the common case: stay quiet.
    if (partial) {
      if (!hasOutputFiles(outputDir)) return result;
      await safeLog("The run didn't finish, saving the output files it produced so far.", "system");
    }

    let version: number | undefined;
    if (output.mode !== "local") {
      try {
        const uploaded = await deps.upload({ prisma, taskId, title, workspacePath, output, log: safeLog, partial });
        if (uploaded.ok) {
          result.uploaded = uploaded.manifest.files.length;
          version = uploaded.manifest.version;
        } else {
          errors.push(uploaded.error);
          await safeLog(`Uploading outputs to remote storage failed: ${uploaded.error}`, "error");
        }
      } catch (err) {
        errors.push(message(err));
        await safeLog(`Uploading outputs to remote storage failed: ${message(err)}`, "error");
      }
      // A final run whose upload didn't land fails; don't also present a local copy as done.
      if (!partial && errors.length > 0) {
        await summarize();
        return { ...result, ok: false, error: errors.join("; ") };
      }
    }

    try {
      const saved = await deps.save({ prisma, taskId, title, outputDir, mode: output.mode, log: safeLog, partial, version });
      result.saved = saved.saved;
      if (saved.folderName) result.folderName = saved.folderName;
      if (saved.errors > 0) errors.push(`${saved.errors} file${saved.errors === 1 ? "" : "s"} couldn't be saved to Files`);
    } catch (err) {
      errors.push(message(err));
      await safeLog(`Saving output files to Files failed: ${message(err)}`, "error");
    }
  } catch (err) {
    errors.push(message(err));
    await safeLog(`Publishing output files failed: ${message(err)}`, "error");
  }

  await summarize();
  return errors.length > 0 ? { ...result, ok: false, error: errors.join("; ") } : result;
}

/** Run endings after which a task's output/ should have been published. */
const FINISHED_STATUSES = new Set(["completed", "no_changes", "failed", "killed", "timedout"]);

/**
 * Whether a finished task is owed a backfill publish (scripts/backfill-task-outputs.ts): a
 * `result` or `repository` task from before every output type published, that has nothing in
 * Files yet but still has files in its workspace's output/. File-based tasks always published,
 * and a task already holding output in Files is left alone so re-running the backfill is a no-op.
 */
export function needsOutputBackfill(task: {
  outputType?: string | null;
  status: string;
  /** File rows already saved for the task. */
  savedFileCount: number;
  /** output/ holds publishable files (see hasOutputFiles()). */
  hasOutputFiles: boolean;
}): boolean {
  const type = task.outputType ?? "repository";
  if (type !== "result" && type !== "repository") return false;
  return FINISHED_STATUSES.has(task.status) && task.savedFileCount === 0 && task.hasOutputFiles;
}
