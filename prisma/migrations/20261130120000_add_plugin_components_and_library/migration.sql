-- Downloadable plugin components: per-worker status on the heartbeat.
ALTER TABLE "WorkerHeartbeat" ADD COLUMN "components" TEXT NOT NULL DEFAULT '{}';

-- Library: files uploaded for agents to use.
CREATE TABLE "LibraryFile" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "workloads" TEXT,
    "size" REAL NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);
CREATE UNIQUE INDEX "LibraryFile_name_key" ON "LibraryFile"("name");
