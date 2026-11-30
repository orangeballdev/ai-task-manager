-- Marks a task's top-level output folder so it stays under Files → Task outputs after the
-- task is deleted (File.taskId is ON DELETE SET NULL).
ALTER TABLE "File" ADD COLUMN "taskOutput" BOOLEAN NOT NULL DEFAULT false;

-- Output folders of tasks that still exist.
UPDATE "File" SET "taskOutput" = true WHERE "parentId" IS NULL AND "isFolder" = true AND "taskId" IS NOT NULL;

-- Output folders of tasks already deleted: a root folder with no task whose files all came
-- from a task run. Task runs store text inline (content) or on disk (diskPath); files the
-- user uploads are always stored in blob, so a folder holding any of those is left alone.
UPDATE "File" SET "taskOutput" = true
WHERE "parentId" IS NULL AND "isFolder" = true AND "taskId" IS NULL
  AND EXISTS (SELECT 1 FROM "File" c WHERE c."parentId" = "File"."id" AND c."isFolder" = false
              AND (c."content" IS NOT NULL OR c."diskPath" IS NOT NULL))
  AND NOT EXISTS (SELECT 1 FROM "File" c WHERE c."parentId" = "File"."id" AND c."isFolder" = false
                  AND c."blob" IS NOT NULL);
