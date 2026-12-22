-- "Request changes" on a suggested task: each request is a ProposalRevision the worker carries out
-- (one model call that rewrites the proposal), after which the proposal waits in the Inbox again.
CREATE TABLE "ProposalRevision" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "proposalId" TEXT NOT NULL,
    "agentId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'queued',
    "feedback" TEXT NOT NULL,
    "beforeTitle" TEXT NOT NULL,
    "beforeDescription" TEXT NOT NULL,
    "note" TEXT,
    "error" TEXT,
    "model" TEXT,
    "inputTokens" INTEGER,
    "outputTokens" INTEGER,
    "cost" REAL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" DATETIME,
    "finishedAt" DATETIME,
    CONSTRAINT "ProposalRevision_proposalId_fkey" FOREIGN KEY ("proposalId") REFERENCES "TaskProposal" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "ProposalRevision_proposalId_createdAt_idx" ON "ProposalRevision"("proposalId", "createdAt");
CREATE INDEX "ProposalRevision_status_createdAt_idx" ON "ProposalRevision"("status", "createdAt");
CREATE INDEX "ProposalRevision_agentId_createdAt_idx" ON "ProposalRevision"("agentId", "createdAt");
