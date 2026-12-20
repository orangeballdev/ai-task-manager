-- Per-repo memory: lessons learned from reviews, injected into later tasks under a token budget.

-- AlterTable
ALTER TABLE "Task" ADD COLUMN "memoryTokens" INTEGER;
ALTER TABLE "Task" ADD COLUMN "memoryLessonIds" TEXT;
ALTER TABLE "Task" ADD COLUMN "memoryExtractionInputTokens" INTEGER;
ALTER TABLE "Task" ADD COLUMN "memoryExtractionOutputTokens" INTEGER;
ALTER TABLE "Task" ADD COLUMN "memoryExtractionCost" REAL;
ALTER TABLE "Task" ADD COLUMN "changeRequestCount" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "Memory" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "scope" TEXT NOT NULL DEFAULT 'repo',
    "scopeKey" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "category" TEXT NOT NULL DEFAULT 'gotcha',
    "source" TEXT NOT NULL DEFAULT 'auto',
    "sourceTaskIds" TEXT NOT NULL DEFAULT '[]',
    "confidence" REAL NOT NULL DEFAULT 0.5,
    "pinned" BOOLEAN NOT NULL DEFAULT false,
    "status" TEXT NOT NULL DEFAULT 'active',
    "useCount" INTEGER NOT NULL DEFAULT 0,
    "lastUsedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateIndex
CREATE INDEX "Memory_scope_scopeKey_status_idx" ON "Memory"("scope", "scopeKey", "status");
