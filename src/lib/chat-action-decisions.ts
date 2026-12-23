// One decision path for the assistant chat's pending actions, whoever decides: the chat card
// and its pending bar (POST /api/assistant/conversations/:id/actions[/:actionId]) and the
// Inbox's chat_action items (POST /api/inbox/decide, /api/v1/inbox/decide, MCP
// decide_inbox_item — through src/lib/inbox-store.ts).
//
//   prepareChatDecision()  checks the conversation and each action (exists, same generation,
//                          still pending, not expired, no reply running) and claims them
//                          atomically (pending → running), so the second of two racing
//                          deciders — two tabs, or the chat and the Inbox — gets a clear 409
//                          and nothing runs twice;
//   runChatDecision()      runs decideAssistantAction() on the claimed rows: executes or
//                          discards them, posts the result into the conversation and lets the
//                          assistant report back on the same turn, exactly as the card did.
//   decideChatActionNow()  the Inbox's form: starts that turn in the background and waits only
//                          for the actions' outcome (not the model's reply) to report it.
import { prisma } from "./db";
import { chatMayUseConnectedServers, claimActions, findConversation, releaseActions } from "./assistant-store";
import { AssistantBusyError, decideAssistantAction, isConversationBusy, type DecidedAction } from "./assistant-runtime";
import { isActionExpired, approvalOutcome } from "./assistant-approvals";
import { resolveAssistantModel, traceAssistant } from "./assistant-http";
import { startTurnInBackground } from "./assistant-turns";
import { getEnabledPlugins } from "./workload-settings";
import { DEFAULT_APP_HOST } from "./app-host";
import { appBaseUrl } from "./slack-assistant";
import type { AssistantAction, AssistantConversation } from "@/generated/prisma/client";

export type ChatDecision = "approve" | "reject";

export type ChatDecisionResult<T> = { ok: true; value: T } | { ok: false; status: number; code: string; message: string };

function fail(status: number, code: string, message: string): ChatDecisionResult<never> {
  return { ok: false, status, code, message };
}

export interface PreparedChatDecision {
  conversation: AssistantConversation;
  claimed: AssistantAction[];
}

const STATUS_WORD: Record<string, string> = { executed: "approved", failed: "approved (it failed)", rejected: "rejected", running: "approved and is running" };

/**
 * Validates and claims `actionIds` of one conversation for the caller. With several ids (Approve
 * all), ids that can't be decided any more are skipped; it fails only when none can.
 */
export async function prepareChatDecision(input: {
  conversationId: string;
  actionIds: readonly string[];
  userId: string | null;
}): Promise<ChatDecisionResult<PreparedChatDecision>> {
  const ids = [...new Set(input.actionIds.filter((id) => typeof id === "string" && id.trim()))];
  if (!ids.length) return fail(400, "invalid_request", "No action to decide.");
  const conversation = await findConversation(input.conversationId, input.userId);
  if (!conversation) return fail(404, "conversation_not_found", "The conversation this action came from no longer exists (it was deleted), so it can't be approved.");

  const rows: AssistantAction[] = await prisma.assistantAction.findMany({ where: { id: { in: ids }, conversationId: conversation.id } });
  const byId = new Map(rows.map((r) => [r.id, r]));
  let firstProblem: ChatDecisionResult<never> | null = null;
  const decidable: string[] = [];
  for (const id of ids) {
    const a = byId.get(id);
    const problem = !a
      ? fail(404, "not_found", "This action no longer exists — the conversation's history was cleared.")
      : a.generation !== conversation.generation
        ? fail(409, "stale", "This conversation was cleared, so this action can no longer be approved or rejected.")
        : a.status !== "pending"
          ? fail(409, "already_decided", `This action was already ${STATUS_WORD[a.status] ?? a.status}.`)
          : isActionExpired({ status: a.status, createdAt: a.createdAt.toISOString() })
            ? fail(409, "expired", "This action expired before it was approved — ask the assistant to prepare it again.")
            : null;
    if (problem) firstProblem ??= problem;
    else decidable.push(id);
  }
  if (!decidable.length) return firstProblem ?? fail(409, "already_decided", "Nothing here is waiting for a decision any more.");
  if (await isConversationBusy(conversation.id)) return fail(409, "busy", new AssistantBusyError().message);

  // Atomic: of two deciders racing past the checks above, only one claims each action.
  const claimed = await claimActions(conversation.id, conversation.generation, decidable);
  if (!claimed.length) return fail(409, "already_decided", "This action was decided a moment ago (in another tab or the Inbox).");
  return { ok: true, value: { conversation, claimed } };
}

/** Where links in tool results (download URLs) point when there's no request: the app's host. */
export async function appOrigin(): Promise<string> {
  const row = await prisma.setting.findUnique({ where: { key: "app_host" } }).catch(() => null);
  return appBaseUrl(row?.value || DEFAULT_APP_HOST);
}

/**
 * Runs the decision turn for prepared (claimed) actions — the same decideAssistantAction() the
 * chat always used: the result goes into the conversation and the assistant reports on it.
 */
export async function runChatDecision(
  prepared: PreparedChatDecision,
  opts: {
    decision: ChatDecision;
    userId: string | null;
    origin: string;
    onTurnStarted?: (turnId: string) => void;
    onActionsDecided?: (actions: DecidedAction[]) => void;
  },
): Promise<void> {
  const { conversation, claimed } = prepared;
  // The follow-up reply needs a model; the decision itself doesn't, so it still goes through
  // (without a reply) when no provider is available.
  const resolved = await resolveAssistantModel(conversation.providerId, conversation.model, conversation.effort).catch(() => ({ ok: false as const, message: "" }));
  const model = resolved.ok ? resolved.value : null;
  const ctx = {
    userId: opts.userId,
    origin: opts.origin,
    enabledPlugins: await getEnabledPlugins(prisma),
    connectedServers: chatMayUseConnectedServers(conversation),
  };
  try {
    await traceAssistant({ resolved: model, conversationId: conversation.id, userId: opts.userId, kind: "decision" }, (telemetry) =>
      decideAssistantAction({
        conversation,
        preclaimed: claimed,
        decision: opts.decision,
        model: model?.model ?? null,
        ctx,
        emit: () => {},
        providerId: model?.provider.id ?? conversation.providerId,
        telemetry,
        onTurnStarted: opts.onTurnStarted,
        onActionsDecided: opts.onActionsDecided,
      }),
    );
  } catch (err) {
    // decideAssistantAction() hands the claims back when its turn never started; anything that
    // failed before it was called (the model lookup can't, but tracing could) does the same.
    await releaseActions(claimed.map((a) => a.id)).catch(() => {});
    throw err;
  }
}

/** How long the Inbox waits for an approved action to finish before answering "still running". */
export const INBOX_DECISION_WAIT_MS = 60_000;

/**
 * The Inbox's Approve / Reject on a chat action (id = the AssistantAction id): the same claim and
 * decision turn as the chat card, started in the background. Answers once the action has run
 * (or after INBOX_DECISION_WAIT_MS), with what happened; the assistant's reply follows in the
 * conversation. A failed run is reported as an error so the Inbox shows it.
 */
export async function decideChatActionNow(
  actionId: string,
  decision: ChatDecision,
  opts: { userId: string | null; origin?: string; waitMs?: number },
): Promise<ChatDecisionResult<{ action: DecidedAction | null; conversationId: string; message: string }>> {
  const row = await prisma.assistantAction.findUnique({ where: { id: actionId }, select: { conversationId: true } });
  if (!row) return fail(404, "not_found", "This chat action no longer exists — its conversation was deleted or its history cleared.");
  const prepared = await prepareChatDecision({ conversationId: row.conversationId, actionIds: [actionId], userId: opts.userId });
  if (!prepared.ok) return prepared;
  const origin = opts.origin ?? (await appOrigin());

  let decided!: (a: DecidedAction[]) => void;
  const outcome = new Promise<DecidedAction[]>((resolve) => (decided = resolve));
  let turnFailed!: (err: unknown) => void;
  const failure = new Promise<never>((_, reject) => (turnFailed = reject));
  failure.catch(() => {});
  try {
    await startTurnInBackground((onStarted) => {
      const run = runChatDecision(prepared.value, { decision, userId: opts.userId, origin, onTurnStarted: onStarted, onActionsDecided: decided });
      run.catch((err) => turnFailed(err));
      return run;
    });
  } catch (err) {
    if (err instanceof AssistantBusyError) return fail(409, "busy", err.message);
    return fail(500, "internal_error", err instanceof Error ? err.message : "The decision couldn't be started.");
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), opts.waitMs ?? INBOX_DECISION_WAIT_MS)));
  let actions: DecidedAction[] | null;
  try {
    actions = await Promise.race([outcome, failure, timeout]);
  } catch (err) {
    return fail(500, "action_failed", `The decision didn't go through: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    if (timer) clearTimeout(timer);
  }
  const conversationId = row.conversationId;
  const action = actions?.[0] ?? null;
  if (!action) {
    return { ok: true, value: { action: null, conversationId, message: "Approved — it's still running; the result will appear in the chat." } };
  }
  const result = approvalOutcome(action);
  if (action.status === "failed") return fail(422, "action_failed", `${result.label}${result.detail ? `: ${result.detail}` : ""}. The assistant explains in the chat.`);
  return { ok: true, value: { action, conversationId, message: `${result.label}${result.detail ? ` — ${result.detail}` : ""}. The assistant reports back in the chat.` } };
}
