-- CreateTable
CREATE TABLE "AgentToolFile" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "isFolder" BOOLEAN NOT NULL DEFAULT false,
    "description" TEXT NOT NULL DEFAULT '',
    "workloads" TEXT,
    "size" REAL NOT NULL,
    "fileCount" INTEGER NOT NULL DEFAULT 1,
    "sourceTaskId" TEXT,
    "lastAccessedAt" DATETIME,
    "lastAccessedBy" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateIndex
CREATE UNIQUE INDEX "AgentToolFile_name_key" ON "AgentToolFile"("name");
