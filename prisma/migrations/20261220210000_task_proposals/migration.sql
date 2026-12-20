-- Suggested tasks: scheduled read-only scans of opted-in saved repos that propose to-do tasks.

-- CreateTable
CREATE TABLE "SuggestionScan" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "repoUrl" TEXT NOT NULL,
    "repoKey" TEXT NOT NULL,
    "repoAlias" TEXT NOT NULL,
    "trigger" TEXT NOT NULL DEFAULT 'schedule',
    "status" TEXT NOT NULL DEFAULT 'running',
    "taskId" TEXT,
    "maxProposals" INTEGER NOT NULL DEFAULT 5,
    "proposalCount" INTEGER NOT NULL DEFAULT 0,
    "duplicateCount" INTEGER NOT NULL DEFAULT 0,
    "inputTokens" INTEGER,
    "outputTokens" INTEGER,
    "estimatedCost" REAL,
    "error" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" DATETIME
);

-- CreateTable
CREATE TABLE "TaskProposal" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "scanId" TEXT,
    "repoUrl" TEXT NOT NULL,
    "repoKey" TEXT NOT NULL,
    "repoAlias" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "rationale" TEXT NOT NULL,
    "size" TEXT NOT NULL DEFAULT 's',
    "category" TEXT NOT NULL DEFAULT 'other',
    "status" TEXT NOT NULL DEFAULT 'pending',
    "dismissReason" TEXT,
    "decidedAt" DATETIME,
    "taskId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "TaskProposal_scanId_fkey" FOREIGN KEY ("scanId") REFERENCES "SuggestionScan" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "SuggestionScan_repoKey_createdAt_idx" ON "SuggestionScan"("repoKey", "createdAt");

-- CreateIndex
CREATE INDEX "SuggestionScan_taskId_idx" ON "SuggestionScan"("taskId");

-- CreateIndex
CREATE INDEX "TaskProposal_status_createdAt_idx" ON "TaskProposal"("status", "createdAt");

-- CreateIndex
CREATE INDEX "TaskProposal_repoKey_status_idx" ON "TaskProposal"("repoKey", "status");
