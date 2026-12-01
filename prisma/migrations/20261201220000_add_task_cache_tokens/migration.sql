-- Prompt-cache tokens per task (summed over its runs), so its cost can be priced fully.
ALTER TABLE "Task" ADD COLUMN "cacheReadTokens" INTEGER;
ALTER TABLE "Task" ADD COLUMN "cacheCreationTokens" INTEGER;
