/**
 * Publishing a task's `output/` folder (Files → Task outputs, and/or the remote bucket picked in
 * the task's storage settings) at the end of a run — *every* run, not only successful ones.
 *
 * It used to happen only on success, so a task that was cancelled, failed, timed out or got
 * interrupted lost whatever the agent had already written to output/ from the user's view (task
 * cmxtpefn9000201mvo8hqc9cm: a finished HTML guide sat in output/ and never reached Files because
 * the task was cancelled while waiting on a hung background job).
 *
 * - `final` (the run completed): exactly the old behaviour. The remote upload goes first and an
 *   upload that doesn't land fails the task (`ok: false`), in which case nothing is saved locally.
 * - `partial` (anything else): best effort. The remote copy and the local copy are each tried,
 *   failures are logged and returned but never thrown, so they can't mask the run's real status.
 *   Both are marked pending, and the task's next publish replaces them in place rather than
 *   adding another version (see saveOutputDirToFiles() / uploadStorageOutputs()).
 *
 * The storage mode is honoured on both paths: "local" saves everything to Files, "remote"
 * uploads everything and keeps only small sidecars in Files, "both" does both.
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
  }) => Promise<{ ok: true; manifest: { files: unknown[] } } | { ok: false; error: string }>;
  save: (opts: {
    prisma: unknown;
    taskId: string;
    title: string;
    outputDir: string;
    mode: StorageOutputMode;
    log: PublishLog;
    partial?: boolean;
  }) => Promise<{ saved: number; errors: number }>;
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

  try {
    if (!fs.existsSync(outputDir)) {
      if (!partial) await safeLog("Output directory not found, no files were produced.", "system");
      return result;
    }
    // An unfinished run with nothing in output/ is the common case: stay quiet.
    if (partial) {
      if (!hasOutputFiles(outputDir)) return result;
      await safeLog("The run didn't finish, saving the output files it produced so far.", "system");
    }

    if (output.mode !== "local") {
      try {
        const uploaded = await deps.upload({ prisma, taskId, title, workspacePath, output, log: safeLog, partial });
        if (uploaded.ok) {
          result.uploaded = uploaded.manifest.files.length;
        } else {
          errors.push(uploaded.error);
          await safeLog(`Uploading outputs to remote storage failed: ${uploaded.error}`, "error");
        }
      } catch (err) {
        errors.push(message(err));
        await safeLog(`Uploading outputs to remote storage failed: ${message(err)}`, "error");
      }
      // A final run whose upload didn't land fails; don't also present a local copy as done.
      if (!partial && errors.length > 0) return { ...result, ok: false, error: errors.join("; ") };
    }

    try {
      const saved = await deps.save({ prisma, taskId, title, outputDir, mode: output.mode, log: safeLog, partial });
      result.saved = saved.saved;
      if (saved.errors > 0) errors.push(`${saved.errors} file${saved.errors === 1 ? "" : "s"} couldn't be saved to Files`);
    } catch (err) {
      errors.push(message(err));
      await safeLog(`Saving output files to Files failed: ${message(err)}`, "error");
    }
  } catch (err) {
    errors.push(message(err));
    await safeLog(`Publishing output files failed: ${message(err)}`, "error");
  }

  return errors.length > 0 ? { ...result, ok: false, error: errors.join("; ") } : result;
}
