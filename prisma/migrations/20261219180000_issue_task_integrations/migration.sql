-- GitHub issues → tasks for the GitHub integration (Settings → Integrations).

-- CreateTable
CREATE TABLE "IssueTaskTrack" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "integrationId" TEXT NOT NULL,
    "repoUrl" TEXT NOT NULL,
    "issueNumber" INTEGER NOT NULL,
    "issueUrl" TEXT NOT NULL DEFAULT '',
    "title" TEXT NOT NULL DEFAULT '',
    "taskId" TEXT,
    "reportedState" TEXT,
    "reportedAt" DATETIME,
    "lastError" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "IssueTaskTrack_integrationId_fkey" FOREIGN KEY ("integrationId") REFERENCES "Integration" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "IssueTaskTrack_integrationId_repoUrl_issueNumber_key" ON "IssueTaskTrack"("integrationId", "repoUrl", "issueNumber");

-- CreateIndex
CREATE INDEX "IssueTaskTrack_taskId_idx" ON "IssueTaskTrack"("taskId");
