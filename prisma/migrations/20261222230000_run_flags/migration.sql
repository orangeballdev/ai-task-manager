-- A run can flag its result for the user's attention (.needs-attention.json): RunFlag rows are
-- shown in the Inbox until dealt with, and Task.flagLevel keeps a flagged run out of Done.
ALTER TABLE "Task" ADD COLUMN "flagLevel" TEXT;

CREATE TABLE "RunFlag" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "taskId" TEXT NOT NULL,
    "scheduleId" TEXT,
    "key" TEXT NOT NULL,
    "level" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 1,
    "status" TEXT NOT NULL DEFAULT 'open',
    "firstRaisedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastRaisedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" DATETIME,
    "resolvedVia" TEXT,
    "resolvedNote" TEXT,
    CONSTRAINT "RunFlag_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "Task" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "RunFlag_status_scheduleId_key_idx" ON "RunFlag"("status", "scheduleId", "key");
CREATE INDEX "RunFlag_taskId_idx" ON "RunFlag"("taskId");
