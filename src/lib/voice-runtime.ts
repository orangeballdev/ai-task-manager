// Voice — model calls and background triggers (pure rules in voice.ts, DB in voice-store.ts).
// One light-model call per draft or learned rule, on the given task's provider or the default
// one; without a usable provider the store falls back to its no-model rules.
import { callFastModel } from "./repo-memory-runtime";
import { prisma } from "./db";
import { proposeVoiceRule, taskUsesVoice, type VoiceModel } from "./voice-store";

export function voiceModel(ctx: { aiProviderId: string | null; useSmartProvider: boolean } = { aiProviderId: null, useSmartProvider: false }): VoiceModel {
  return async (system, user, feature, maxOutputTokens) => {
    const r = await callFastModel(user, ctx.aiProviderId, ctx.useSmartProvider, { system, feature, maxOutputTokens });
    return r ? { text: r.text, model: r.model } : null;
  };
}

/**
 * Request-changes feedback on a task that wrote external communication (labelled
 * external-comms) may be about how it sounds: ask the light model for one rule and queue it in
 * the Inbox. Fire-and-forget; never throws, never slows the review.
 */
export function triggerVoiceLearning(taskId: string, feedback: string): void {
  if (!feedback?.trim()) return;
  void (async () => {
    const task = await prisma.task.findUnique({ where: { id: taskId }, select: { labels: true, prSummary: true, aiProviderId: true, useSmartProvider: true } });
    if (!task || !taskUsesVoice(task.labels)) return;
    await proposeVoiceRule(
      { taskId, feedback, before: task.prSummary ? task.prSummary.slice(0, 8000) : null },
      voiceModel({ aiProviderId: task.aiProviderId ?? null, useSmartProvider: !!task.useSmartProvider }),
      { origin: "feedback" },
    );
  })().catch((err) => console.error(`Voice learning for task ${taskId} failed (non-fatal):`, err));
}
