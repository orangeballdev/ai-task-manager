-- Approval rules (src/lib/approval-rules.ts) and the requests/decisions they produce (audit log).

-- CreateTable
CREATE TABLE "ApprovalRule" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "scope" TEXT NOT NULL DEFAULT 'global',
    "scopeKey" TEXT NOT NULL DEFAULT '',
    "repoUrl" TEXT,
    "agentId" TEXT,
    "action" TEXT NOT NULL,
    "effect" TEXT NOT NULL DEFAULT 'require',
    "config" TEXT NOT NULL DEFAULT '{}',
    "note" TEXT,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "createdByUserId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "ApprovalRule_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "Agent" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "ApprovalRule_scope_scopeKey_idx" ON "ApprovalRule"("scope", "scopeKey");

-- CreateIndex
CREATE INDEX "ApprovalRule_agentId_idx" ON "ApprovalRule"("agentId");

-- CreateTable
CREATE TABLE "ApprovalRequest" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "taskId" TEXT NOT NULL,
    "taskTitle" TEXT NOT NULL DEFAULT '',
    "agentId" TEXT,
    "repoUrls" TEXT,
    "action" TEXT NOT NULL,
    "phase" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "details" TEXT,
    "reason" TEXT NOT NULL,
    "ruleIds" TEXT NOT NULL DEFAULT '[]',
    "payload" TEXT NOT NULL DEFAULT '{}',
    "fingerprint" TEXT NOT NULL DEFAULT '',
    "status" TEXT NOT NULL DEFAULT 'pending',
    "decisionNote" TEXT,
    "decidedByUserId" TEXT,
    "decidedVia" TEXT,
    "requestedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedAt" DATETIME,
    "toldAt" DATETIME,
    "consumedAt" DATETIME
);

-- CreateIndex
CREATE INDEX "ApprovalRequest_status_idx" ON "ApprovalRequest"("status");

-- CreateIndex
CREATE INDEX "ApprovalRequest_taskId_idx" ON "ApprovalRequest"("taskId");

-- CreateIndex
CREATE INDEX "ApprovalRequest_requestedAt_idx" ON "ApprovalRequest"("requestedAt");
