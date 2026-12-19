-- Chat usage shares the LLM gateway's usage table (source "chat"); the API key columns become
-- optional because chat events have none.
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_LlmGatewayUsage" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "source" TEXT NOT NULL DEFAULT 'gateway',
    "kind" TEXT NOT NULL DEFAULT 'model',
    "apiKeyId" TEXT,
    "apiKeyName" TEXT,
    "format" TEXT NOT NULL,
    "providerId" TEXT,
    "providerName" TEXT,
    "providerType" TEXT,
    "model" TEXT,
    "inputTokens" INTEGER NOT NULL DEFAULT 0,
    "outputTokens" INTEGER NOT NULL DEFAULT 0,
    "cacheReadTokens" INTEGER NOT NULL DEFAULT 0,
    "cacheCreationTokens" INTEGER NOT NULL DEFAULT 0,
    "estimatedCost" REAL,
    "errorType" TEXT,
    "durationMs" INTEGER NOT NULL DEFAULT 0,
    "userId" TEXT,
    "conversationId" TEXT,
    "turnId" TEXT,
    "turnKind" TEXT,
    "toolName" TEXT,
    "outcome" TEXT,
    "messageCount" INTEGER,
    "timeToFirstTokenMs" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
INSERT INTO "new_LlmGatewayUsage" ("id", "apiKeyId", "apiKeyName", "format", "providerId", "providerName", "providerType", "model", "inputTokens", "outputTokens", "cacheReadTokens", "cacheCreationTokens", "estimatedCost", "errorType", "durationMs", "createdAt")
SELECT "id", "apiKeyId", "apiKeyName", "format", "providerId", "providerName", "providerType", "model", "inputTokens", "outputTokens", "cacheReadTokens", "cacheCreationTokens", "estimatedCost", "errorType", "durationMs", "createdAt" FROM "LlmGatewayUsage";
DROP TABLE "LlmGatewayUsage";
ALTER TABLE "new_LlmGatewayUsage" RENAME TO "LlmGatewayUsage";
CREATE INDEX "LlmGatewayUsage_createdAt_idx" ON "LlmGatewayUsage"("createdAt");
CREATE INDEX "LlmGatewayUsage_source_createdAt_idx" ON "LlmGatewayUsage"("source", "createdAt");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;
