-- AlterTable
ALTER TABLE "McpServer" ADD COLUMN "authType" TEXT NOT NULL DEFAULT 'none';
ALTER TABLE "McpServer" ADD COLUMN "oauthClientId" TEXT;
ALTER TABLE "McpServer" ADD COLUMN "oauthClientSecret" TEXT;
ALTER TABLE "McpServer" ADD COLUMN "oauthClientManual" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "McpServer" ADD COLUMN "oauthMetadata" TEXT;
ALTER TABLE "McpServer" ADD COLUMN "oauthAccessToken" TEXT;
ALTER TABLE "McpServer" ADD COLUMN "oauthRefreshToken" TEXT;
ALTER TABLE "McpServer" ADD COLUMN "oauthExpiresAt" DATETIME;
ALTER TABLE "McpServer" ADD COLUMN "oauthConnectedAt" DATETIME;
ALTER TABLE "McpServer" ADD COLUMN "oauthState" TEXT;
ALTER TABLE "McpServer" ADD COLUMN "oauthCodeVerifier" TEXT;
ALTER TABLE "McpServer" ADD COLUMN "oauthStateExpiresAt" DATETIME;

-- CreateIndex
CREATE UNIQUE INDEX "McpServer_oauthState_key" ON "McpServer"("oauthState");
