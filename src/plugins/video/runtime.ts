// Video plugin worker hooks.
import fs from "fs";
import path from "path";
import type { WorkloadRuntime } from "../runtime-types";
import { missingRequiredNow } from "../../worker/capabilities";
import { videoManifest } from "./manifest";
import { readOutputManifestInto } from "../shared-runtime";

export const videoRuntime: WorkloadRuntime = {
  async beforeRun(ctx) {
    // Pre-flight: re-check the toolchain right before spawning (a binary can vanish since
    // the last heartbeat) so we fail fast instead of halfway through a render.
    const missing = await missingRequiredNow(videoManifest.requires);
    if (missing.length > 0) {
      return { ok: false, error: `${missing.join(", ")} isn't installed on this worker. Download FFmpeg in Settings → Plugins → Video, then re-run the task.` };
    }
    fs.mkdirSync(path.join(ctx.workspacePath, "work"), { recursive: true });
    fs.mkdirSync(path.join(ctx.workspacePath, "output"), { recursive: true });
    const inputDir = path.join(ctx.workspacePath, "input");
    const hasInputs = fs.existsSync(inputDir) && fs.readdirSync(inputDir).some((n) => !n.startsWith("."));
    let hasAttachments = false;
    try { hasAttachments = Array.isArray(JSON.parse(ctx.task.attachments ?? "[]")) && JSON.parse(ctx.task.attachments ?? "[]").length > 0; } catch { /* none */ }
    if (!hasInputs && !hasAttachments) {
      await ctx.log("No input media: the agent will create the video from scratch (or from URLs in the description).", "system");
    }
    return { ok: true };
  },
  async afterRun(ctx) {
    await readOutputManifestInto(ctx);
  },
};
