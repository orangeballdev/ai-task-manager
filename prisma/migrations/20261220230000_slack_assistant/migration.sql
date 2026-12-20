-- Slack runs on the platform assistant: a Slack thread maps to an AssistantConversation
-- (source "slack"). The old Slack-only chat state (SlackConversation) is replaced; tasks it
-- created that haven't been reported yet carry over to SlackTaskWatch so the thread still
-- hears when they finish.

-- AlterTable
ALTER TABLE "AssistantConversation" ADD COLUMN "source" TEXT NOT NULL DEFAULT 'app';

-- CreateTable
CREATE TABLE "SlackThread" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "channelId" TEXT NOT NULL,
    "threadTs" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "slackUserId" TEXT NOT NULL,
    "appUserId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "SlackTaskWatch" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "channelId" TEXT NOT NULL,
    "threadTs" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "notified" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateIndex
CREATE UNIQUE INDEX "SlackThread_channelId_threadTs_key" ON "SlackThread"("channelId", "threadTs");

-- CreateIndex
CREATE INDEX "SlackThread_conversationId_idx" ON "SlackThread"("conversationId");

-- CreateIndex
CREATE UNIQUE INDEX "SlackTaskWatch_channelId_threadTs_taskId_key" ON "SlackTaskWatch"("channelId", "threadTs", "taskId");

-- CreateIndex
CREATE INDEX "SlackTaskWatch_notified_idx" ON "SlackTaskWatch"("notified");

-- Carry over unreported tasks from the old Slack conversations. In a DM the old bot keyed
-- the conversation by the channel id and replied outside a thread: thread_ts is then the
-- channel id, which the poller posts without.
INSERT INTO "SlackTaskWatch" ("id", "channelId", "threadTs", "taskId", "notified", "createdAt")
SELECT 'legacy_' || "threadTs", "channelId", "threadTs", "taskId", false, CURRENT_TIMESTAMP
FROM "SlackConversation"
WHERE "taskId" IS NOT NULL AND "notified" = false;

-- DropTable
DROP TABLE "SlackConversation";
