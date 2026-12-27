-- Which agent's repository settings chose a task's base branch / target branch (null = none).
-- The worker requires those branches to exist instead of falling back to the default one.
ALTER TABLE "TaskRepo" ADD COLUMN "branchAgent" TEXT;
ALTER TABLE "TaskRepo" ADD COLUMN "targetBranchAgent" TEXT;
