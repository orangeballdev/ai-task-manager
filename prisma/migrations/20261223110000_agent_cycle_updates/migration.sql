-- The short update a cycle reports to the Inbox (src/lib/agent-updates.ts). Cycles from before
-- this keep NULL and report nothing.

-- AlterTable
ALTER TABLE "AgentCycle" ADD COLUMN "update" TEXT;
ALTER TABLE "AgentCycle" ADD COLUMN "updateKind" TEXT;
ALTER TABLE "AgentCycle" ADD COLUMN "updateKey" TEXT;
ALTER TABLE "AgentCycle" ADD COLUMN "updateDismissedAt" DATETIME;
