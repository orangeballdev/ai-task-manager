/**
 * Rule suggestions — background trigger. Called when a review requests changes
 * (requestTaskChanges(), per-file reviewTaskFiles(); MCP review_task goes through the former).
 * Fire-and-forget: never throws, never slows the review. Recording is keyword maths and a few
 * queries; the only model call is the draft, on the light model, when a group crosses the
 * threshold (rule-suggestions-store.ts).
 */
import { callFastModel } from "./repo-memory-runtime";
import { DRAFT_MAX_OUTPUT_TOKENS, DRAFT_SYSTEM_PROMPT } from "./rule-suggestions";
import { recordFeedback, type Drafter } from "./rule-suggestions-store";

export const fastModelDrafter: Drafter = async (userMessage, ctx) => {
  const r = await callFastModel(userMessage, ctx.aiProviderId, ctx.useSmartProvider, {
    system: DRAFT_SYSTEM_PROMPT,
    feature: "rule-suggestion-draft",
    maxOutputTokens: DRAFT_MAX_OUTPUT_TOKENS,
  });
  if (!r) return null;
  return {
    text: r.text,
    model: r.model,
    inputTokens: (r.usage.inputTokens ?? 0) + (r.usage.cacheReadTokens ?? 0) + (r.usage.cacheCreationTokens ?? 0),
    outputTokens: r.usage.outputTokens ?? 0,
    cost: r.cost,
  };
};

/** Records request-changes feedback for rule suggestions in the background. */
export function triggerFeedbackSignal(taskId: string, feedback: string): void {
  if (!feedback?.trim()) return;
  void recordFeedback(taskId, feedback, { drafter: fastModelDrafter }).catch((err) => {
    console.error(`Rule suggestion recording for task ${taskId} failed (non-fatal):`, err);
  });
}
