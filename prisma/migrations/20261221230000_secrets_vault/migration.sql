-- Secrets vault (docs/design/secrets-vault.md): envelope-encrypted secrets, per-task/agent
-- grants and the append-only access log.

-- CreateTable
CREATE TABLE "VaultSecret" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "name" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'api_key',
    "description" TEXT,
    "envVar" TEXT,
    "origin" TEXT,
    "username" TEXT,
    "backend" TEXT NOT NULL DEFAULT 'builtin',
    "externalRef" TEXT,
    "ciphertext" TEXT,
    "wrappedKey" TEXT,
    "keyId" TEXT,
    "hint" TEXT,
    "requireApproval" BOOLEAN NOT NULL DEFAULT false,
    "ownerUserId" TEXT,
    "createdByUserId" TEXT,
    "lastUsedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "VaultGrant" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "secretId" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "taskId" TEXT,
    "agentId" TEXT,
    "envVar" TEXT,
    "createdByUserId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "VaultGrant_secretId_fkey" FOREIGN KEY ("secretId") REFERENCES "VaultSecret" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "VaultGrant_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "Task" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "VaultGrant_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "Agent" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "VaultAccess" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "secretId" TEXT,
    "secretName" TEXT NOT NULL,
    "taskId" TEXT,
    "taskTitle" TEXT,
    "agentId" TEXT,
    "action" TEXT NOT NULL,
    "outcome" TEXT NOT NULL,
    "detail" TEXT,
    "approvalRequestId" TEXT,
    "actor" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateIndex
CREATE UNIQUE INDEX "VaultSecret_name_key" ON "VaultSecret"("name");

-- CreateIndex
CREATE INDEX "VaultGrant_secretId_idx" ON "VaultGrant"("secretId");

-- CreateIndex
CREATE INDEX "VaultGrant_taskId_idx" ON "VaultGrant"("taskId");

-- CreateIndex
CREATE INDEX "VaultGrant_agentId_idx" ON "VaultGrant"("agentId");

-- CreateIndex
CREATE INDEX "VaultAccess_secretId_idx" ON "VaultAccess"("secretId");

-- CreateIndex
CREATE INDEX "VaultAccess_taskId_idx" ON "VaultAccess"("taskId");

-- CreateIndex
CREATE INDEX "VaultAccess_createdAt_idx" ON "VaultAccess"("createdAt");
