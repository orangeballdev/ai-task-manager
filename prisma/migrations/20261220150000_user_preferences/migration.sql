-- User preference memory: a small per-user style profile (Memory rows with scope 'user'),
-- injected into later tasks under a token budget.

-- AlterTable
ALTER TABLE "Task" ADD COLUMN "preferenceTokens" INTEGER;
ALTER TABLE "Task" ADD COLUMN "preferenceIds" TEXT;
ALTER TABLE "Task" ADD COLUMN "preferenceExtractionInputTokens" INTEGER;
ALTER TABLE "Task" ADD COLUMN "preferenceExtractionOutputTokens" INTEGER;
ALTER TABLE "Task" ADD COLUMN "preferenceExtractionCost" REAL;
ALTER TABLE "Task" ADD COLUMN "prSnapshot" TEXT;
