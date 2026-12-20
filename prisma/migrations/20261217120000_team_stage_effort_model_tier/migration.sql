-- Per-stage effort and provider-agnostic model tier on team members, and each connection's
-- tier → model mapping. All nullable: existing teams inherit the task's model and effort as before.

-- AlterTable
ALTER TABLE "TeamMember" ADD COLUMN "effort" TEXT;
ALTER TABLE "TeamMember" ADD COLUMN "modelTier" TEXT;

-- AlterTable
ALTER TABLE "AIProvider" ADD COLUMN "tierModels" TEXT;
