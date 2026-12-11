-- AlterTable
ALTER TABLE "Task" ADD COLUMN "createdByUserId" TEXT;

-- AlterTable
ALTER TABLE "ApiKey" ADD COLUMN "createdByUserId" TEXT;

-- AlterTable
ALTER TABLE "Webhook" ADD COLUMN "repoBranch" TEXT;
ALTER TABLE "Webhook" ADD COLUMN "mode" TEXT NOT NULL DEFAULT 'task';
ALTER TABLE "Webhook" ADD COLUMN "reviewOnUpdate" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Webhook" ADD COLUMN "createdByUserId" TEXT;

-- AlterTable
ALTER TABLE "WebhookEvent" ADD COLUMN "dedupeKey" TEXT;

-- CreateIndex
CREATE INDEX "WebhookEvent_webhookId_dedupeKey_idx" ON "WebhookEvent"("webhookId", "dedupeKey");

-- CreateTable
CREATE TABLE "AuthProvider" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "type" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "clientSecret" TEXT NOT NULL,
    "issuer" TEXT,
    "scopes" TEXT,
    "allowSignUp" BOOLEAN NOT NULL DEFAULT false,
    "allowedDomains" TEXT,
    "isEnabled" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "UserIdentity" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "providerId" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "email" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastUsedAt" DATETIME,
    CONSTRAINT "UserIdentity_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "UserIdentity_providerId_fkey" FOREIGN KEY ("providerId") REFERENCES "AuthProvider" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "UserIdentity_providerId_subject_key" ON "UserIdentity"("providerId", "subject");
CREATE INDEX "UserIdentity_userId_idx" ON "UserIdentity"("userId");

-- CreateTable
CREATE TABLE "UserSshKey" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "keyType" TEXT NOT NULL,
    "publicKey" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "privateKey" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastUsedAt" DATETIME,
    CONSTRAINT "UserSshKey_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "UserSshKey_userId_idx" ON "UserSshKey"("userId");
