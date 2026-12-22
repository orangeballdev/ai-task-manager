-- Agents can be set to ask before creating tasks: planned tasks then wait as proposals carrying their full plan.
ALTER TABLE "Agent" ADD COLUMN "requireTaskApproval" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "TaskProposal" ADD COLUMN "taskPlan" TEXT;
