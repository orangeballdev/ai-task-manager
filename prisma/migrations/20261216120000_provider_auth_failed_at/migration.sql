-- When a connection's login last failed; the smart picker skips it while set.

-- AlterTable
ALTER TABLE "AIProvider" ADD COLUMN "authFailedAt" DATETIME;
