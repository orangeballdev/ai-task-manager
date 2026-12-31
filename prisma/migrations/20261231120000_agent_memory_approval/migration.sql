-- Agents save and correct their own learned notes without asking, unless this is on. Notes already
-- waiting for approval are left as they are.
ALTER TABLE "Agent" ADD COLUMN "requireMemoryApproval" BOOLEAN NOT NULL DEFAULT false;
