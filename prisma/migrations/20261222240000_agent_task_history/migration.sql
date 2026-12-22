-- What an agent keeps of a task after the task is deleted: its usage (budgets) and a short outcome.
CREATE TABLE "AgentTaskRecord" (
    "taskId" TEXT NOT NULL PRIMARY KEY,
    "agentId" TEXT NOT NULL,
    "isCycle" BOOLEAN NOT NULL DEFAULT false,
    "title" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "reviewStatus" TEXT,
    "result" TEXT,
    "prUrl" TEXT,
    "prMerged" BOOLEAN NOT NULL DEFAULT false,
    "changeRequestCount" INTEGER NOT NULL DEFAULT 0,
    "inputTokens" INTEGER NOT NULL DEFAULT 0,
    "outputTokens" INTEGER NOT NULL DEFAULT 0,
    "cacheCreationTokens" INTEGER NOT NULL DEFAULT 0,
    "estimatedCost" REAL NOT NULL DEFAULT 0,
    "taskCreatedAt" DATETIME NOT NULL,
    "taskUpdatedAt" DATETIME NOT NULL,
    "deletedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AgentTaskRecord_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "Agent" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "AgentTaskRecord_agentId_taskUpdatedAt_idx" ON "AgentTaskRecord"("agentId", "taskUpdatedAt");

-- Usage of records that have since expired, so the all-time total never drops.
ALTER TABLE "Agent" ADD COLUMN "expiredTaskTokens" REAL NOT NULL DEFAULT 0;
ALTER TABLE "Agent" ADD COLUMN "expiredTaskCost" REAL NOT NULL DEFAULT 0;
