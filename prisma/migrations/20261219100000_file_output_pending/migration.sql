-- Output folders saved from a run that didn't finish; the next save replaces them in place.

-- AlterTable
ALTER TABLE "File" ADD COLUMN "outputPending" BOOLEAN NOT NULL DEFAULT false;
