-- Connectors: external accounts (Google Calendar, Gmail, Google Drive, Notion) agents can use.

-- AlterTable
ALTER TABLE "Task" ADD COLUMN "connectors" TEXT;

-- CreateTable
CREATE TABLE "Connector" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "type" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "ownerUserId" TEXT,
    "accountLabel" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "statusMessage" TEXT,
    "credentials" TEXT,
    "scopes" TEXT NOT NULL DEFAULT '[]',
    "capabilities" TEXT NOT NULL DEFAULT '[]',
    "oauthState" TEXT,
    "oauthCodeVerifier" TEXT,
    "oauthPendingCapabilities" TEXT,
    "oauthStateExpiresAt" DATETIME,
    "connectedAt" DATETIME,
    "lastUsedAt" DATETIME,
    "lastTestedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "Connector_ownerUserId_fkey" FOREIGN KEY ("ownerUserId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "Connector_oauthState_key" ON "Connector"("oauthState");

-- CreateIndex
CREATE INDEX "Connector_ownerUserId_idx" ON "Connector"("ownerUserId");
