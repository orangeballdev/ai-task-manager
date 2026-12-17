-- The provider the worker assigned to a task automatically (vs one the user pinned).

-- AlterTable
ALTER TABLE "Task" ADD COLUMN "autoAssignedProviderId" TEXT;
