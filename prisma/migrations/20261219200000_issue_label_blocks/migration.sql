-- GitHub issues → tasks: labelled issues on public repositories waiting for a maintainer's approval.

-- CreateTable
CREATE TABLE "IssueLabelBlock" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "integrationId" TEXT NOT NULL,
    "repoUrl" TEXT NOT NULL,
    "issueNumber" INTEGER NOT NULL,
    "issueUrl" TEXT NOT NULL DEFAULT '',
    "title" TEXT NOT NULL DEFAULT '',
    "reason" TEXT NOT NULL,
    "labelEventKey" TEXT NOT NULL,
    "commentedAt" DATETIME,
    "lastError" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "IssueLabelBlock_integrationId_fkey" FOREIGN KEY ("integrationId") REFERENCES "Integration" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "IssueLabelBlock_integrationId_repoUrl_issueNumber_key" ON "IssueLabelBlock"("integrationId", "repoUrl", "issueNumber");

-- Issue outcome reports only look at tasks updated since the last scan.
-- CreateIndex
CREATE INDEX "Task_updatedAt_idx" ON "Task"("updatedAt");
