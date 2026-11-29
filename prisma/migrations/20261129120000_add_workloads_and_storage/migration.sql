-- Workload plugins (src/plugins/registry.ts), remote storage and worker heartbeats.
ALTER TABLE "Task" ADD COLUMN "workload" TEXT NOT NULL DEFAULT 'coding';
ALTER TABLE "Task" ADD COLUMN "workloadOptions" TEXT;
ALTER TABLE "Task" ADD COLUMN "storageInputs" TEXT;
ALTER TABLE "Task" ADD COLUMN "storageOutput" TEXT;
ALTER TABLE "Task" ADD COLUMN "remoteOutputs" TEXT;
ALTER TABLE "Task" ADD COLUMN "outputManifest" TEXT;
ALTER TABLE "Task" ADD COLUMN "fileReviews" TEXT;
ALTER TABLE "Task" ADD COLUMN "sourceTaskId" TEXT;
ALTER TABLE "Task" ADD COLUMN "workerId" TEXT;
CREATE INDEX "Task_sourceTaskId_idx" ON "Task"("sourceTaskId");

-- Backfill (same mapping as inferWorkload() in src/lib/workloads.ts, unit-tested):
-- design output -> design; file/result output with no repos -> general; everything else -> coding.
UPDATE "Task" SET "workload" = 'design' WHERE "outputType" = 'design';
UPDATE "Task" SET "workload" = 'general'
  WHERE "outputType" IN ('file', 'result')
    AND NOT EXISTS (SELECT 1 FROM "TaskRepo" WHERE "TaskRepo"."taskId" = "Task"."id");

ALTER TABLE "Team" ADD COLUMN "workload" TEXT;

CREATE TABLE "StorageConnection" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "type" TEXT NOT NULL DEFAULT 's3',
    "bucket" TEXT NOT NULL,
    "region" TEXT NOT NULL DEFAULT 'us-east-1',
    "endpoint" TEXT,
    "forcePathStyle" BOOLEAN NOT NULL DEFAULT false,
    "credentialSource" TEXT NOT NULL DEFAULT 'keys',
    "accessKeyId" TEXT,
    "secretAccessKey" TEXT,
    "defaultPrefix" TEXT,
    "writable" BOOLEAN NOT NULL DEFAULT true,
    "isEnabled" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

CREATE TABLE "WorkerHeartbeat" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "hostname" TEXT NOT NULL,
    "imageTag" TEXT,
    "version" TEXT,
    "capabilities" TEXT NOT NULL DEFAULT '[]',
    "startedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
ALTER TABLE "File" ADD COLUMN "diskPath" TEXT;
