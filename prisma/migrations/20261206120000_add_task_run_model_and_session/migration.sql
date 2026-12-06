-- The model and effort the last agent run actually used (shows smart picks on the task page).
ALTER TABLE "Task" ADD COLUMN "lastRunModel" TEXT;
ALTER TABLE "Task" ADD COLUMN "lastRunEffort" TEXT;
-- The Claude CLI session an interrupted run can be resumed from (src/lib/providers/cli-session.ts).
ALTER TABLE "Task" ADD COLUMN "agentSessionId" TEXT;
ALTER TABLE "Task" ADD COLUMN "agentSessionDir" TEXT;
