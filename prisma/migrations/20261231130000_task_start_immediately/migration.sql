-- "Start immediately": set while a task waits for the worker to start it ahead of the queue and
-- past the start limits. Null for every existing task, which keep queueing as before.
ALTER TABLE "Task" ADD COLUMN "startImmediatelyAt" DATETIME;

-- CreateIndex
CREATE INDEX "Task_startImmediatelyAt_idx" ON "Task"("startImmediatelyAt");
