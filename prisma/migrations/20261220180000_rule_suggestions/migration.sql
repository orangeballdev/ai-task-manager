-- Rule suggestions: repeated request-changes feedback grouped by keyword signature, suggested as
-- a permanent rule (repo default context, a skill or a user preference) once a group is big enough.

-- CreateTable
CREATE TABLE "FeedbackSignal" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "taskId" TEXT NOT NULL,
    "taskTitle" TEXT NOT NULL,
    "repoKeys" TEXT NOT NULL DEFAULT '[]',
    "text" TEXT NOT NULL,
    "keywords" TEXT NOT NULL,
    "suggestionId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "RuleSuggestion" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "status" TEXT NOT NULL DEFAULT 'collecting',
    "keywordCounts" TEXT NOT NULL DEFAULT '{}',
    "signalCount" INTEGER NOT NULL DEFAULT 0,
    "taskCount" INTEGER NOT NULL DEFAULT 0,
    "repoKeys" TEXT NOT NULL DEFAULT '[]',
    "rule" TEXT,
    "title" TEXT,
    "destination" TEXT,
    "destinationRepoUrl" TEXT,
    "destinationSkill" TEXT,
    "draftModel" TEXT,
    "draftInputTokens" INTEGER,
    "draftOutputTokens" INTEGER,
    "draftCost" REAL,
    "draftedAtCount" INTEGER NOT NULL DEFAULT 0,
    "dismissedAtCount" INTEGER,
    "snoozedUntil" DATETIME,
    "acceptedAt" DATETIME,
    "appliedTo" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateIndex
CREATE INDEX "FeedbackSignal_suggestionId_idx" ON "FeedbackSignal"("suggestionId");

-- CreateIndex
CREATE INDEX "RuleSuggestion_status_updatedAt_idx" ON "RuleSuggestion"("status", "updatedAt");
