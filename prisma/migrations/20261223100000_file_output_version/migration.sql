-- Marks the version folders (v1, v2, …) inside a task's output folder. Output folders saved
-- before this keep NULL and stay where they are (src/lib/output-versions.ts).

-- AlterTable
ALTER TABLE "File" ADD COLUMN "outputVersion" INTEGER;
