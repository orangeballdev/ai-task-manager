// Slack ↔ platform assistant — the flow, with the I/O injected.
//
// A Slack thread is one platform-assistant conversation (SlackThread → AssistantConversation,
// source "slack"). handleMessage() maps a message to its thread's conversation (starting one
// for a new DM or @mention), checks the sender may act in it, and runs the assistant's own
// turn (runAssistantTurn() via deps.runTurn) as the conversation's app account; the reply,
// any Approve/Reject cards and errors are posted in the thread. handleDecision() is a click
// on one of those buttons: it checks the clicker may decide, then approves or rejects
// through the assistant's own decideAssistantAction() (deps.decide) and posts the follow-up.
//
// Nothing here touches Slack, the DB or the model directly — src/integrations/slack.ts
// passes the real dependencies, and src/lib/__tests__/slack-assistant.test.ts fakes.
import type { AssistantEvent } from "./assistant-runtime";
import {
  type AppUserChoice,
  type CardAction,
  type SlackAssistantConfig,
  type SlackMessagePayload,
  type IncomingMessage,
  THINKING_REACTION,
  THINKING_TEXT,
  TurnCollector,
  canActInThread,
  confirmationCard,
  decidedCard,
  decodeButtonValue,
  errorMessage,
  notAllowedText,
  replyMessages,
} from "./slack-assistant";

export interface ThreadRow {
  id: string;
  channelId: string;
  threadTs: string;
  conversationId: string;
  slackUserId: string;
  appUserId: string | null;
}

/** The conversation fields the bridge reads (an AssistantConversation row). */
export interface ConversationRow {
  id: string;
  generation: number;
  createdByUserId: string | null;
}

export interface ActionRow extends CardAction {
  generation: number;
}

export interface SlackPoster {
  /** Posts in the thread; returns the message ts (null if Slack didn't say). */
  post(channelId: string, threadTs: string, message: SlackMessagePayload): Promise<string | null>;
  update(channelId: string, ts: string, message: SlackMessagePayload): Promise<void>;
  /** Only `userId` sees it. */
  ephemeral(channelId: string, userId: string, threadTs: string, text: string): Promise<void>;
  react(channelId: string, ts: string, name: string): Promise<void>;
  unreact(channelId: string, ts: string, name: string): Promise<void>;
}

export interface BridgeDeps<C extends ConversationRow = ConversationRow> {
  slack: SlackPoster;
  config(): Promise<SlackAssistantConfig>;
  /** The app's base URL, for absolute links. */
  appUrl(): Promise<string>;
  /** Which app account a Slack user runs as (chooseAppUser()). */
  resolveUser(slackUserId: string): Promise<AppUserChoice>;
  findThread(channelId: string, threadTs: string): Promise<ThreadRow | null>;
  findThreadByConversation(conversationId: string): Promise<ThreadRow | null>;
  /** A new conversation (source "slack", owned by `appUserId`) for this thread; replaces the thread's mapping if it had one. */
  startConversation(thread: Omit<ThreadRow, "id" | "conversationId">): Promise<ThreadRow>;
  loadConversation(id: string): Promise<C | null>;
  isBusy(conversationId: string): boolean;
  /** runAssistantTurn() for this conversation, as its owner, streaming through `emit`. */
  runTurn(conversation: C, text: string, emit: (e: AssistantEvent) => void): Promise<void>;
  /** decideAssistantAction() for this conversation, as its owner, streaming through `emit`. */
  decide(conversation: C, actionId: string, decision: "approve" | "reject", emit: (e: AssistantEvent) => void): Promise<void>;
  findAction(conversationId: string, actionId: string): Promise<ActionRow | null>;
  /** Remember tasks so the thread hears when they finish. */
  watchTasks(channelId: string, threadTs: string, taskIds: string[]): Promise<void>;
  log?: (msg: string, err?: unknown) => void;
}

export type MessageOutcome =
  | "ignored"
  | "empty"
  | "refused_user"
  | "not_allowed"
  | "busy"
  | "answered"
  | "failed";

export type DecisionOutcome = "invalid" | "not_found" | "not_allowed" | "stale" | "already_decided" | "decided" | "failed";

const HELP_TEXT =
  "Hi! Ask me anything about your tasks, or tell me what you'd like done — e.g. _\"fix the flaky login test in api\"_ or _\"rename CLAUDE.md to AGENTS.md on all my repos\"_. Reply in this thread to follow up.";

async function quietly(fn: () => Promise<unknown>, log?: BridgeDeps["log"], what = "slack call") {
  try {
    await fn();
  } catch (err) {
    log?.(`[slack] ${what} failed`, err);
  }
}

/** Posts what a turn produced: the reply (into the placeholder when there is one), errors, then a card per confirmation. */
async function publishTurn<C extends ConversationRow>(
  deps: BridgeDeps<C>,
  thread: ThreadRow,
  collector: TurnCollector,
  placeholderTs: string | null,
  base: string,
): Promise<void> {
  const reply = collector.replyText();
  const messages: SlackMessagePayload[] = reply ? replyMessages(reply, base) : [];
  for (const err of collector.errors) messages.push({ text: errorMessage(err), blocks: [{ type: "section", text: { type: "mrkdwn", text: errorMessage(err) } }] });
  if (!messages.length) {
    const text = collector.confirmations.length ? ":point_down: This needs your approval." : ":white_check_mark: Done.";
    messages.push({ text, blocks: [{ type: "section", text: { type: "mrkdwn", text } }] });
  }
  let first = true;
  for (const m of messages) {
    if (first && placeholderTs) {
      try {
        await deps.slack.update(thread.channelId, placeholderTs, m);
      } catch (err) {
        deps.log?.("[slack] couldn't replace the thinking message", err);
        await deps.slack.post(thread.channelId, thread.threadTs, m);
      }
    } else {
      await deps.slack.post(thread.channelId, thread.threadTs, m);
    }
    first = false;
  }
  for (const action of collector.confirmations) {
    await deps.slack.post(thread.channelId, thread.threadTs, confirmationCard(action, thread.conversationId, thread.slackUserId, base));
  }
  if (collector.taskIds.size) {
    await quietly(() => deps.watchTasks(thread.channelId, thread.threadTs, [...collector.taskIds]), deps.log, "watching tasks");
  }
}

/** A DM, @mention or thread reply → the assistant's answer in the thread. */
export async function handleMessage<C extends ConversationRow>(deps: BridgeDeps<C>, msg: IncomingMessage): Promise<MessageOutcome> {
  let thread = await deps.findThread(msg.channelId, msg.threadTs);
  if (!thread && msg.mustExist) return "ignored";

  if (!msg.text.trim()) {
    await deps.slack.post(msg.channelId, msg.threadTs, { text: HELP_TEXT, blocks: [{ type: "section", text: { type: "mrkdwn", text: HELP_TEXT } }] });
    return "empty";
  }

  const user = await deps.resolveUser(msg.slackUserId);
  if (thread) {
    const actor = { slackUserId: msg.slackUserId, appUserId: user.ok ? user.userId : null };
    if (!canActInThread(thread, actor, "continue")) {
      await deps.slack.ephemeral(msg.channelId, msg.slackUserId, msg.threadTs, notAllowedText(thread, "continue"));
      return "not_allowed";
    }
  }
  if (!user.ok) {
    await deps.slack.post(msg.channelId, msg.threadTs, { text: errorMessage(user.message), blocks: [{ type: "section", text: { type: "mrkdwn", text: errorMessage(user.message) } }] });
    return "refused_user";
  }

  let conversation = thread ? await deps.loadConversation(thread.conversationId) : null;
  if (!thread || !conversation) {
    // A new thread, or its conversation was deleted in the app: the thread starts afresh.
    // It runs as the thread starter's account (a follow-up from the same account keeps it).
    thread = await deps.startConversation({
      channelId: msg.channelId,
      threadTs: msg.threadTs,
      slackUserId: thread?.slackUserId ?? msg.slackUserId,
      appUserId: thread ? thread.appUserId : user.userId,
    });
    conversation = await deps.loadConversation(thread.conversationId);
    if (!conversation) throw new Error("The conversation could not be created.");
  }

  if (deps.isBusy(conversation.id)) {
    await deps.slack.ephemeral(msg.channelId, msg.slackUserId, msg.threadTs, ":hourglass_flowing_sand: I'm still answering your previous message in this thread. Send this again once I've replied.");
    return "busy";
  }

  const base = await deps.appUrl();
  await quietly(() => deps.slack.react(msg.channelId, msg.messageTs, THINKING_REACTION), deps.log, "adding the thinking reaction");
  let placeholderTs: string | null = null;
  try {
    placeholderTs = await deps.slack.post(msg.channelId, thread.threadTs, { text: THINKING_TEXT, blocks: [{ type: "context", elements: [{ type: "mrkdwn", text: THINKING_TEXT }] }] });
  } catch (err) {
    deps.log?.("[slack] couldn't post the thinking message", err);
  }

  const collector = new TurnCollector();
  let outcome: MessageOutcome = "answered";
  try {
    await deps.runTurn(conversation, msg.text, collector.push);
  } catch (err) {
    deps.log?.("[slack] assistant turn failed", err);
    collector.errors.push(err instanceof Error ? err.message : String(err));
    outcome = "failed";
  }
  try {
    await publishTurn(deps, thread, collector, placeholderTs, base);
  } finally {
    await quietly(() => deps.slack.unreact(msg.channelId, msg.messageTs, THINKING_REACTION), deps.log, "removing the thinking reaction");
  }
  return outcome;
}

export interface DecisionClick {
  decision: "approve" | "reject";
  /** The button's value (encodeButtonValue()). */
  value: unknown;
  clickerSlackUserId: string;
  channelId: string;
  /** The card's message ts, updated in place. */
  messageTs: string | null;
}

/** An Approve/Reject click → the assistant's own decision flow, then its follow-up in the thread. */
export async function handleDecision<C extends ConversationRow>(deps: BridgeDeps<C>, click: DecisionClick): Promise<DecisionOutcome> {
  const value = decodeButtonValue(click.value);
  if (!value) {
    await deps.slack.ephemeral(click.channelId, click.clickerSlackUserId, "", "This button isn't valid any more.");
    return "invalid";
  }
  const thread = await deps.findThreadByConversation(value.conversationId);
  if (!thread) {
    await deps.slack.ephemeral(click.channelId, click.clickerSlackUserId, "", "This conversation no longer exists, so there's nothing to approve.");
    return "not_found";
  }
  const [config, user] = await Promise.all([deps.config(), deps.resolveUser(click.clickerSlackUserId)]);
  const actor = { slackUserId: click.clickerSlackUserId, appUserId: user.ok ? user.userId : null };
  if (!canActInThread(thread, actor, "decide", config.approverIds)) {
    await deps.slack.ephemeral(thread.channelId, click.clickerSlackUserId, thread.threadTs, notAllowedText(thread, "decide"));
    return "not_allowed";
  }

  const base = await deps.appUrl();
  const conversation = await deps.loadConversation(value.conversationId);
  const action = conversation ? await deps.findAction(conversation.id, value.actionId) : null;
  if (!conversation || !action || action.generation !== conversation.generation) {
    const text = "This conversation was cleared or deleted, so this can no longer be approved or rejected.";
    if (click.messageTs) await quietly(() => deps.slack.update(thread.channelId, click.messageTs!, { text, blocks: [{ type: "section", text: { type: "mrkdwn", text: `:no_entry_sign: ${text}` } }] }), deps.log, "updating the card");
    return "stale";
  }
  if (action.status !== "pending") {
    if (click.messageTs) await quietly(() => deps.slack.update(thread.channelId, click.messageTs!, decidedCard(action, null, base)), deps.log, "updating the card");
    await deps.slack.ephemeral(thread.channelId, click.clickerSlackUserId, thread.threadTs, `This was already ${action.status === "running" ? "approved and is running" : action.status}.`);
    return "already_decided";
  }
  if (deps.isBusy(conversation.id)) {
    await deps.slack.ephemeral(thread.channelId, click.clickerSlackUserId, thread.threadTs, ":hourglass_flowing_sand: I'm still answering in this thread. Click again once I've replied.");
    return "already_decided";
  }

  // Buttons off straight away, so a second click can't look like it did something.
  if (click.messageTs) {
    const interim = click.decision === "approve" ? decidedCard({ ...action, status: "running" }, click.clickerSlackUserId, base) : decidedCard({ ...action, status: "rejected" }, click.clickerSlackUserId, base);
    await quietly(() => deps.slack.update(thread.channelId, click.messageTs!, interim), deps.log, "updating the card");
  }
  let placeholderTs: string | null = null;
  try {
    placeholderTs = await deps.slack.post(thread.channelId, thread.threadTs, { text: THINKING_TEXT, blocks: [{ type: "context", elements: [{ type: "mrkdwn", text: THINKING_TEXT }] }] });
  } catch (err) {
    deps.log?.("[slack] couldn't post the thinking message", err);
  }

  const collector = new TurnCollector();
  let outcome: DecisionOutcome = "decided";
  try {
    await deps.decide(conversation, action.id, click.decision, collector.push);
  } catch (err) {
    deps.log?.("[slack] decision failed", err);
    collector.errors.push(err instanceof Error ? err.message : String(err));
    outcome = "failed";
  }
  const finished = collector.actionResults.find((a) => a.id === action.id) ?? (await deps.findAction(conversation.id, action.id));
  if (click.messageTs && finished) {
    // Still pending (the decision never got as far as claiming it): the buttons come back.
    const card = finished.status === "pending" ? confirmationCard(finished, thread.conversationId, thread.slackUserId, base) : decidedCard(finished, click.clickerSlackUserId, base);
    await quietly(() => deps.slack.update(thread.channelId, click.messageTs!, card), deps.log, "updating the card");
  }
  await publishTurn(deps, thread, collector, placeholderTs, base);
  return outcome;
}
