-- Scheduled pull request reviews for the GitHub / GitLab / Bitbucket integrations.

-- AlterTable
ALTER TABLE "Integration" ADD COLUMN "lastPolledAt" DATETIME;
ALTER TABLE "Integration" ADD COLUMN "lastPollError" TEXT;

-- CreateTable
CREATE TABLE "PrReviewTrack" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "integrationId" TEXT NOT NULL,
    "repoUrl" TEXT NOT NULL,
    "prNumber" INTEGER NOT NULL,
    "prUrl" TEXT NOT NULL DEFAULT '',
    "title" TEXT NOT NULL DEFAULT '',
    "status" TEXT NOT NULL DEFAULT 'open',
    "headSha" TEXT,
    "lastReviewedSha" TEXT,
    "lastReviewedAt" DATETIME,
    "pendingSha" TEXT,
    "pendingTaskId" TEXT,
    "failedSha" TEXT,
    "lastTaskId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "PrReviewTrack_integrationId_fkey" FOREIGN KEY ("integrationId") REFERENCES "Integration" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "PrReviewTrack_integrationId_repoUrl_prNumber_key" ON "PrReviewTrack"("integrationId", "repoUrl", "prNumber");

-- CreateIndex
CREATE INDEX "PrReviewTrack_pendingTaskId_idx" ON "PrReviewTrack"("pendingTaskId");
