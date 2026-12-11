-- Webhook trigger URLs become random UUIDs (publicId) owned by a user account.
--
-- Migration path for slug-based webhooks: every existing webhook gets a fresh UUID trigger
-- URL, and its old slug moves to "legacySlug", which the receiver keeps accepting (with a
-- Deprecation header) until the owner clicks "Retire old URL" on the Webhooks page. So
-- existing integrations keep working; repoint them at the new URL, then retire the old one.
--
-- Owners that no longer exist are cleared (the webhook becomes unowned, adopted by the next
-- account that edits it) so the new foreign key holds.

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_Webhook" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "publicId" TEXT NOT NULL,
    "legacySlug" TEXT,
    "secretToken" TEXT NOT NULL,
    "secretHeader" TEXT NOT NULL DEFAULT 'X-Webhook-Secret',
    "taskTitle" TEXT NOT NULL,
    "taskDescription" TEXT NOT NULL,
    "taskContext" TEXT,
    "repoUrl" TEXT,
    "repoAlias" TEXT,
    "repoBranch" TEXT,
    "mode" TEXT NOT NULL DEFAULT 'task',
    "reviewOnUpdate" BOOLEAN NOT NULL DEFAULT true,
    "createdByUserId" TEXT,
    "isEnabled" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "Webhook_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
INSERT INTO "new_Webhook" ("id", "name", "publicId", "legacySlug", "secretToken", "secretHeader", "taskTitle", "taskDescription", "taskContext", "repoUrl", "repoAlias", "repoBranch", "mode", "reviewOnUpdate", "createdByUserId", "isEnabled", "createdAt", "updatedAt")
SELECT
    "id",
    "name",
    -- a random UUID v4 (version nibble 4, variant 8/9/a/b)
    lower(
        hex(randomblob(4)) || '-' ||
        hex(randomblob(2)) || '-4' ||
        substr(hex(randomblob(2)), 2) || '-' ||
        substr('89ab', 1 + (abs(random()) % 4), 1) || substr(hex(randomblob(2)), 2) || '-' ||
        hex(randomblob(6))
    ),
    "slug",
    "secretToken",
    "secretHeader",
    "taskTitle",
    "taskDescription",
    "taskContext",
    "repoUrl",
    "repoAlias",
    "repoBranch",
    "mode",
    "reviewOnUpdate",
    CASE WHEN "createdByUserId" IN (SELECT "id" FROM "User") THEN "createdByUserId" ELSE NULL END,
    "isEnabled",
    "createdAt",
    "updatedAt"
FROM "Webhook";
DROP TABLE "Webhook";
ALTER TABLE "new_Webhook" RENAME TO "Webhook";
CREATE UNIQUE INDEX "Webhook_publicId_key" ON "Webhook"("publicId");
CREATE UNIQUE INDEX "Webhook_legacySlug_key" ON "Webhook"("legacySlug");
CREATE INDEX "Webhook_createdByUserId_idx" ON "Webhook"("createdByUserId");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;
