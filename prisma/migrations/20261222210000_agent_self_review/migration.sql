-- Agents learn from feedback: review decisions per agent, weekly self-reviews, suggestions for the
-- agent's own instructions / learned notes, and a version history of its instructions.
-- Memory expiry moves from planning cycles to days since a note was last used.

ALTER TABLE "Agent" ADD COLUMN "memoryExpiryDays" INTEGER NOT NULL DEFAULT 60;
ALTER TABLE "Agent" ADD COLUMN "selfReviewEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Agent" ADD COLUMN "lastSelfReviewAt" DATETIME;

-- Never shorter than before: an agent set to keep notes for N cycles keeps them at least N days,
-- and at least the new 60-day default.
UPDATE "Agent" SET "memoryExpiryDays" = MIN(365, MAX(60, "memoryExpiryCycles"));

-- The clock restarts at the upgrade, so the switch to days deletes nothing by itself.
UPDATE "AgentMemoryNote" SET "lastUsedAt" = CURRENT_TIMESTAMP WHERE "kind" = 'learned';

CREATE TABLE "AgentFeedback" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "agentId" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'user',
    "text" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AgentFeedback_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "Agent" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "AgentFeedback_agentId_createdAt_idx" ON "AgentFeedback"("agentId", "createdAt");
CREATE INDEX "AgentFeedback_taskId_idx" ON "AgentFeedback"("taskId");

CREATE TABLE "AgentReview" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "agentId" TEXT NOT NULL,
    "trigger" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'running',
    "summary" TEXT,
    "feedbackCount" INTEGER NOT NULL DEFAULT 0,
    "suggestionCount" INTEGER NOT NULL DEFAULT 0,
    "model" TEXT,
    "inputTokens" INTEGER,
    "outputTokens" INTEGER,
    "cost" REAL,
    "error" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" DATETIME,
    CONSTRAINT "AgentReview_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "Agent" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "AgentReview_agentId_createdAt_idx" ON "AgentReview"("agentId", "createdAt");

CREATE TABLE "AgentSuggestion" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "agentId" TEXT NOT NULL,
    "reviewId" TEXT,
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "title" TEXT NOT NULL,
    "explanation" TEXT NOT NULL,
    "evidence" TEXT NOT NULL DEFAULT '[]',
    "beforeText" TEXT,
    "afterText" TEXT,
    "noteOps" TEXT,
    "noteSnapshot" TEXT,
    "weakens" BOOLEAN NOT NULL DEFAULT false,
    "rejectReason" TEXT,
    "appliedText" TEXT,
    "decidedBy" TEXT,
    "decidedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AgentSuggestion_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "Agent" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "AgentSuggestion_agentId_status_idx" ON "AgentSuggestion"("agentId", "status");
CREATE INDEX "AgentSuggestion_status_createdAt_idx" ON "AgentSuggestion"("status", "createdAt");

CREATE TABLE "AgentInstructionVersion" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "agentId" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "actor" TEXT,
    "suggestionId" TEXT,
    "restoredFromId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AgentInstructionVersion_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "Agent" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "AgentInstructionVersion_agentId_createdAt_idx" ON "AgentInstructionVersion"("agentId", "createdAt");

-- Version 1 of every existing agent's instructions, so the first edit after the upgrade can be undone.
INSERT INTO "AgentInstructionVersion" ("id", "agentId", "text", "source", "createdAt")
SELECT 'v1_' || "id", "id", "instructions", 'upgrade', CURRENT_TIMESTAMP FROM "Agent";
