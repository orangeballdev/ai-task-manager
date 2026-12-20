-- Assistant-mode webhooks: a signed delivery starts a non-interactive platform-assistant
-- conversation (source "webhook") whose confirmations are auto-approved within the
-- webhook's guardrails. See src/lib/webhook-assistant.ts.

-- AlterTable
ALTER TABLE "Webhook" ADD COLUMN "assistantInstructions" TEXT;
ALTER TABLE "Webhook" ADD COLUMN "runAsUserId" TEXT;
ALTER TABLE "Webhook" ADD COLUMN "allowedActions" TEXT;
ALTER TABLE "Webhook" ADD COLUMN "maxTasksPerEvent" INTEGER NOT NULL DEFAULT 5;
ALTER TABLE "Webhook" ADD COLUMN "rateLimitPerHour" INTEGER NOT NULL DEFAULT 30;

-- AlterTable
ALTER TABLE "WebhookEvent" ADD COLUMN "deliveryKey" TEXT;
ALTER TABLE "WebhookEvent" ADD COLUMN "conversationId" TEXT;
ALTER TABLE "WebhookEvent" ADD COLUMN "eventType" TEXT;
ALTER TABLE "WebhookEvent" ADD COLUMN "payload" TEXT;
ALTER TABLE "WebhookEvent" ADD COLUMN "log" TEXT;
ALTER TABLE "WebhookEvent" ADD COLUMN "taskIds" TEXT;
ALTER TABLE "WebhookEvent" ADD COLUMN "finishedAt" DATETIME;

-- AlterTable
ALTER TABLE "AssistantAction" ADD COLUMN "autoApproved" BOOLEAN NOT NULL DEFAULT false;

-- CreateIndex
CREATE INDEX "WebhookEvent_webhookId_createdAt_idx" ON "WebhookEvent"("webhookId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "WebhookEvent_webhookId_deliveryKey_key" ON "WebhookEvent"("webhookId", "deliveryKey");
