-- Home's Recent grid: pins move from each browser's localStorage to the server, per user, so
-- they sync across devices and are available to MCP (pin_item / unpin_item / list_recent).
-- Pins saved in a browser are imported once by the Home page (POST /api/recent/pins/import).

-- CreateTable
CREATE TABLE "RecentPin" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userKey" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "RecentPin_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "Task" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "RecentPin_userKey_taskId_key" ON "RecentPin"("userKey", "taskId");

-- CreateIndex
CREATE INDEX "RecentPin_userKey_createdAt_idx" ON "RecentPin"("userKey", "createdAt");

-- CreateIndex
CREATE INDEX "RecentPin_taskId_idx" ON "RecentPin"("taskId");
