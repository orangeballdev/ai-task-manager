/**
 * User preference memory — background extraction. Called when a style signal occurs:
 * review feedback (request changes / per-file changes), a task message stating a standing
 * preference, or a PR title/body the user edited on the Git host. Fire-and-forget: the caller
 * never waits and nothing here can fail or slow it.
 *
 * Cheap by construction: {@link styleInputOf} drops non-style signals before any model call
 * (code feedback costs nothing), the input is the style sentences only (≤ ~250 tokens), and
 * the one call runs on the provider family's light model with a 200-token reply cap. Its
 * tokens/cost go to the task's preferenceExtraction* fields, apart from the run's own usage.
 */
import { prisma } from "./db";
import { callFastModel } from "./repo-memory-runtime";
import { resolveTaskOwnerId } from "./ssh-keys-store";
import {
  PREFERENCE_EXTRACTION_SYSTEM_PROMPT,
  buildPreferenceExtractionInput,
  parsePreferenceReply,
  userPreferenceKey,
  type PreferenceSignal,
} from "./user-preferences";
import { arePreferencesEnabled, savePreferences } from "./user-preferences-store";

const MAX_OUTPUT_TOKENS = 200;

// One extraction per profile + signal text at a time (a double-submitted review shouldn't pay twice).
const inFlight = new Set<string>();

export interface PreferenceSignalSource {
  /** The task the signal is about (its provider runs the call and its row carries the cost). */
  taskId?: string | null;
  /** Whose profile learns; defaults to the task's owner, then the local profile. */
  userId?: string | null;
}

/** Learns from a style signal in the background. Never throws, never awaited by callers. */
export function triggerPreferenceLearning(signal: PreferenceSignal, source: PreferenceSignalSource): void {
  // The cheap gate first, synchronously: a non-style signal never touches the DB.
  if (buildPreferenceExtractionInput(signal) === null) return;
  void runPreferenceExtraction(signal, source).catch((err) => {
    console.error("User preference extraction failed (non-fatal):", err);
  });
}

/** The extraction itself (exported for tests). Returns the ids added/merged, or null when skipped. */
export async function runPreferenceExtraction(signal: PreferenceSignal, source: PreferenceSignalSource): Promise<{ added: string[]; merged: string[]; removed: string[] } | null> {
  const task = source.taskId
    ? await prisma.task.findUnique({ where: { id: source.taskId }, select: { id: true, title: true, aiProviderId: true, useSmartProvider: true } })
    : null;
  const ownerId = source.userId !== undefined ? source.userId : task ? await resolveTaskOwnerId(task.id) : null;
  const userKey = userPreferenceKey(ownerId);
  if (!(await arePreferencesEnabled(userKey))) return null;
  const userMessage = buildPreferenceExtractionInput(signal, task?.title);
  if (!userMessage) return null;

  const lockKey = `${userKey}:${userMessage.length}:${userMessage.slice(0, 80)}`;
  if (inFlight.has(lockKey)) return null;
  inFlight.add(lockKey);
  try {
    const result = await callFastModel(userMessage, task?.aiProviderId ?? null, task?.useSmartProvider ?? false, {
      system: PREFERENCE_EXTRACTION_SYSTEM_PROMPT,
      feature: "user-preference-extract",
      maxOutputTokens: MAX_OUTPUT_TOKENS,
    });
    if (!result) return null;
    const prefs = parsePreferenceReply(result.text);
    const inputTokens = (result.usage.inputTokens ?? 0) + (result.usage.cacheReadTokens ?? 0) + (result.usage.cacheCreationTokens ?? 0);
    const outputTokens = result.usage.outputTokens ?? 0;
    const saved = await savePreferences(userKey, prefs, { source: "auto", sourceTaskId: task?.id ?? null });

    if (task) {
      // Read-modify-write rather than `increment`: SQLite keeps NULL + n as NULL.
      const cur = await prisma.task.findUnique({
        where: { id: task.id },
        select: { preferenceExtractionInputTokens: true, preferenceExtractionOutputTokens: true, preferenceExtractionCost: true },
      });
      await prisma.task.update({
        where: { id: task.id },
        data: {
          preferenceExtractionInputTokens: (cur?.preferenceExtractionInputTokens ?? 0) + inputTokens,
          preferenceExtractionOutputTokens: (cur?.preferenceExtractionOutputTokens ?? 0) + outputTokens,
          ...(result.cost != null && { preferenceExtractionCost: (cur?.preferenceExtractionCost ?? 0) + result.cost }),
        },
      });
      const what = signal.kind === "review_feedback" ? "review feedback" : signal.kind === "chat_statement" ? "your message" : `edited ${signal.what === "pr_title" ? "PR title" : "PR description"}`;
      const changed = [...saved.added, ...saved.merged];
      await prisma.taskLog.create({
        data: {
          taskId: task.id,
          level: "system",
          content: `User preferences: ${what} → ${prefs.length ? `learned ${saved.added.length} new, confirmed ${saved.merged.length}${saved.removed.length ? `, replaced ${saved.removed.length}` : ""}` : "no standing style preference"} (${result.model}, ${inputTokens + outputTokens} tokens${result.cost != null ? `, $${result.cost.toFixed(4)}` : ""})${changed.length ? ` [${changed.join(", ")}]` : ""}`,
        },
      });
    }
    return saved;
  } finally {
    inFlight.delete(lockKey);
  }
}
