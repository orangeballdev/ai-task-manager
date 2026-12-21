-- Agents: long-lived, goal-driven team members that own tasks (src/lib/agents.ts), their cycles,
-- Task.agentId (the owning agent) and TaskProposal.agentId (proposals an agent's cycle made).

-- CreateTable
CREATE TABLE "Agent" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "goal" TEXT NOT NULL,
    "successMetric" TEXT NOT NULL DEFAULT '',
    "metricTarget" REAL,
    "metricCurrent" REAL,
    "instructions" TEXT NOT NULL DEFAULT '',
    "repos" TEXT,
    "connectors" TEXT,
    "teamId" TEXT,
    "schedule" TEXT,
    "triggers" TEXT,
    "budgetCycleUsd" REAL,
    "budgetCycleTokens" INTEGER,
    "budgetWeekUsd" REAL,
    "budgetWeekTokens" INTEGER,
    "budgetGoalUsd" REAL,
    "budgetGoalTokens" INTEGER,
    "maxNewTasksPerCycle" INTEGER NOT NULL DEFAULT 3,
    "triageEnabled" BOOLEAN NOT NULL DEFAULT true,
    "status" TEXT NOT NULL DEFAULT 'active',
    "statusReason" TEXT,
    "memory" TEXT NOT NULL DEFAULT '',
    "createdByUserId" TEXT,
    "lastWokeAt" DATETIME,
    "handledEvents" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "Agent_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "AgentCycle" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "agentId" TEXT NOT NULL,
    "trigger" TEXT NOT NULL,
    "triggerDetail" TEXT,
    "status" TEXT NOT NULL DEFAULT 'queued',
    "inputSummary" TEXT,
    "triageResult" TEXT,
    "triageReason" TEXT,
    "triageModel" TEXT,
    "triageInputTokens" INTEGER,
    "triageOutputTokens" INTEGER,
    "triageCost" REAL,
    "taskId" TEXT,
    "tier" TEXT,
    "actions" TEXT,
    "summary" TEXT,
    "inputTokens" INTEGER,
    "outputTokens" INTEGER,
    "estimatedCost" REAL,
    "error" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" DATETIME,
    CONSTRAINT "AgentCycle_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "Agent" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- AlterTable
ALTER TABLE "TaskProposal" ADD COLUMN "agentId" TEXT;

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_Task" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "context" TEXT,
    "provider" TEXT NOT NULL DEFAULT 'cli',
    "model" TEXT,
    "outputType" TEXT NOT NULL DEFAULT 'repository',
    "status" TEXT NOT NULL DEFAULT 'pending',
    "position" INTEGER NOT NULL DEFAULT 0,
    "priority" TEXT NOT NULL DEFAULT 'normal',
    "effort" TEXT,
    "retryCount" INTEGER NOT NULL DEFAULT 0,
    "reviewIterationCount" INTEGER NOT NULL DEFAULT 0,
    "nextRetryAt" DATETIME,
    "scheduledFor" DATETIME,
    "workspacePath" TEXT,
    "inputTokens" INTEGER,
    "outputTokens" INTEGER,
    "estimatedCost" REAL,
    "branchName" TEXT,
    "commitSha" TEXT,
    "prSummary" TEXT,
    "cronExpression" TEXT,
    "maxRuns" INTEGER,
    "runCount" INTEGER NOT NULL DEFAULT 0,
    "pushToMain" BOOLEAN NOT NULL DEFAULT false,
    "targetBranch" TEXT,
    "createPR" BOOLEAN NOT NULL DEFAULT false,
    "prUrl" TEXT,
    "prNumber" INTEGER,
    "prUrls" TEXT,
    "prError" TEXT,
    "mergeableState" TEXT,
    "ciStatus" TEXT,
    "hasConflict" BOOLEAN NOT NULL DEFAULT false,
    "conflictMessage" TEXT,
    "noChanges" BOOLEAN NOT NULL DEFAULT false,
    "tokenBudget" INTEGER,
    "costBudget" REAL,
    "attachments" TEXT,
    "attachmentsFolder" TEXT,
    "contextFiles" TEXT,
    "notes" TEXT,
    "labels" TEXT,
    "sourceEmail" TEXT,
    "testPlan" TEXT,
    "reviewStatus" TEXT,
    "systemPrompt" TEXT,
    "isRecurringTemplate" BOOLEAN NOT NULL DEFAULT false,
    "isEnabled" BOOLEAN NOT NULL DEFAULT true,
    "isHailMary" BOOLEAN NOT NULL DEFAULT false,
    "createValidationTask" BOOLEAN NOT NULL DEFAULT false,
    "useSmartProvider" BOOLEAN NOT NULL DEFAULT false,
    "lastScheduledAt" DATETIME,
    "recurringTemplateId" TEXT,
    "hailMaryEligible" BOOLEAN NOT NULL DEFAULT false,
    "hailMaryBurstLimit" INTEGER,
    "aiProviderId" TEXT,
    "dependsOnTaskId" TEXT,
    "teamId" TEXT,
    "toolAccess" TEXT,
    "allowSubtasks" BOOLEAN NOT NULL DEFAULT false,
    "parentTaskId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    "teamProgress" TEXT,
    "telemetryTraceId" TEXT,
    "telemetrySpanId" TEXT,
    "reviewOnly" BOOLEAN NOT NULL DEFAULT false,
    "reviewRepo" TEXT,
    "reviewBranch" TEXT,
    "reviewCommits" TEXT,
    "reviewPrUrl" TEXT,
    "hiddenOnBoard" BOOLEAN NOT NULL DEFAULT false,
    "workload" TEXT NOT NULL DEFAULT 'coding',
    "workloadOptions" TEXT,
    "storageInputs" TEXT,
    "storageOutput" TEXT,
    "remoteOutputs" TEXT,
    "outputManifest" TEXT,
    "fileReviews" TEXT,
    "sourceTaskId" TEXT,
    "workerId" TEXT,
    "toolRequest" TEXT,
    "cacheReadTokens" INTEGER,
    "cacheCreationTokens" INTEGER,
    "failedAttempts" INTEGER NOT NULL DEFAULT 0,
    "lastRunModel" TEXT,
    "lastRunEffort" TEXT,
    "agentSessionId" TEXT,
    "agentSessionDir" TEXT,
    "createdByUserId" TEXT,
    "autoAssignedProviderId" TEXT,
    "connectors" TEXT,
    "memoryTokens" INTEGER,
    "memoryLessonIds" TEXT,
    "memoryExtractionInputTokens" INTEGER,
    "memoryExtractionOutputTokens" INTEGER,
    "memoryExtractionCost" REAL,
    "changeRequestCount" INTEGER NOT NULL DEFAULT 0,
    "preferenceTokens" INTEGER,
    "preferenceIds" TEXT,
    "preferenceExtractionInputTokens" INTEGER,
    "preferenceExtractionOutputTokens" INTEGER,
    "preferenceExtractionCost" REAL,
    "prSnapshot" TEXT,
    "agentId" TEXT,
    CONSTRAINT "Task_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "Agent" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Task_parentTaskId_fkey" FOREIGN KEY ("parentTaskId") REFERENCES "Task" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Task_recurringTemplateId_fkey" FOREIGN KEY ("recurringTemplateId") REFERENCES "Task" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Task_aiProviderId_fkey" FOREIGN KEY ("aiProviderId") REFERENCES "AIProvider" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Task_dependsOnTaskId_fkey" FOREIGN KEY ("dependsOnTaskId") REFERENCES "Task" ("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "Task_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
INSERT INTO "new_Task" ("id", "title", "description", "context", "provider", "model", "outputType", "status", "position", "priority", "effort", "retryCount", "reviewIterationCount", "nextRetryAt", "scheduledFor", "workspacePath", "inputTokens", "outputTokens", "estimatedCost", "branchName", "commitSha", "prSummary", "cronExpression", "maxRuns", "runCount", "pushToMain", "targetBranch", "createPR", "prUrl", "prNumber", "prUrls", "prError", "mergeableState", "ciStatus", "hasConflict", "conflictMessage", "noChanges", "tokenBudget", "costBudget", "attachments", "attachmentsFolder", "contextFiles", "notes", "labels", "sourceEmail", "testPlan", "reviewStatus", "systemPrompt", "isRecurringTemplate", "isEnabled", "isHailMary", "createValidationTask", "useSmartProvider", "lastScheduledAt", "recurringTemplateId", "hailMaryEligible", "hailMaryBurstLimit", "aiProviderId", "dependsOnTaskId", "teamId", "toolAccess", "allowSubtasks", "parentTaskId", "createdAt", "updatedAt", "teamProgress", "telemetryTraceId", "telemetrySpanId", "reviewOnly", "reviewRepo", "reviewBranch", "reviewCommits", "reviewPrUrl", "hiddenOnBoard", "workload", "workloadOptions", "storageInputs", "storageOutput", "remoteOutputs", "outputManifest", "fileReviews", "sourceTaskId", "workerId", "toolRequest", "cacheReadTokens", "cacheCreationTokens", "failedAttempts", "lastRunModel", "lastRunEffort", "agentSessionId", "agentSessionDir", "createdByUserId", "autoAssignedProviderId", "connectors", "memoryTokens", "memoryLessonIds", "memoryExtractionInputTokens", "memoryExtractionOutputTokens", "memoryExtractionCost", "changeRequestCount", "preferenceTokens", "preferenceIds", "preferenceExtractionInputTokens", "preferenceExtractionOutputTokens", "preferenceExtractionCost", "prSnapshot") SELECT "id", "title", "description", "context", "provider", "model", "outputType", "status", "position", "priority", "effort", "retryCount", "reviewIterationCount", "nextRetryAt", "scheduledFor", "workspacePath", "inputTokens", "outputTokens", "estimatedCost", "branchName", "commitSha", "prSummary", "cronExpression", "maxRuns", "runCount", "pushToMain", "targetBranch", "createPR", "prUrl", "prNumber", "prUrls", "prError", "mergeableState", "ciStatus", "hasConflict", "conflictMessage", "noChanges", "tokenBudget", "costBudget", "attachments", "attachmentsFolder", "contextFiles", "notes", "labels", "sourceEmail", "testPlan", "reviewStatus", "systemPrompt", "isRecurringTemplate", "isEnabled", "isHailMary", "createValidationTask", "useSmartProvider", "lastScheduledAt", "recurringTemplateId", "hailMaryEligible", "hailMaryBurstLimit", "aiProviderId", "dependsOnTaskId", "teamId", "toolAccess", "allowSubtasks", "parentTaskId", "createdAt", "updatedAt", "teamProgress", "telemetryTraceId", "telemetrySpanId", "reviewOnly", "reviewRepo", "reviewBranch", "reviewCommits", "reviewPrUrl", "hiddenOnBoard", "workload", "workloadOptions", "storageInputs", "storageOutput", "remoteOutputs", "outputManifest", "fileReviews", "sourceTaskId", "workerId", "toolRequest", "cacheReadTokens", "cacheCreationTokens", "failedAttempts", "lastRunModel", "lastRunEffort", "agentSessionId", "agentSessionDir", "createdByUserId", "autoAssignedProviderId", "connectors", "memoryTokens", "memoryLessonIds", "memoryExtractionInputTokens", "memoryExtractionOutputTokens", "memoryExtractionCost", "changeRequestCount", "preferenceTokens", "preferenceIds", "preferenceExtractionInputTokens", "preferenceExtractionOutputTokens", "preferenceExtractionCost", "prSnapshot" FROM "Task";
DROP TABLE "Task";
ALTER TABLE "new_Task" RENAME TO "Task";
CREATE INDEX "Task_recurringTemplateId_idx" ON "Task"("recurringTemplateId");
CREATE INDEX "Task_dependsOnTaskId_idx" ON "Task"("dependsOnTaskId");
CREATE INDEX "Task_parentTaskId_idx" ON "Task"("parentTaskId");
CREATE INDEX "Task_sourceTaskId_idx" ON "Task"("sourceTaskId");
CREATE INDEX "Task_updatedAt_idx" ON "Task"("updatedAt");
CREATE INDEX "Task_agentId_idx" ON "Task"("agentId");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

-- CreateIndex
CREATE INDEX "Agent_status_idx" ON "Agent"("status");

-- CreateIndex
CREATE INDEX "AgentCycle_agentId_createdAt_idx" ON "AgentCycle"("agentId", "createdAt");

-- CreateIndex
CREATE INDEX "AgentCycle_status_idx" ON "AgentCycle"("status");

-- CreateIndex
CREATE INDEX "AgentCycle_taskId_idx" ON "AgentCycle"("taskId");

-- CreateIndex
CREATE INDEX "TaskProposal_agentId_status_idx" ON "TaskProposal"("agentId", "status");
