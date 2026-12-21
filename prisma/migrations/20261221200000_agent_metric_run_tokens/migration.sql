-- Agents: a note with the latest metric value (set_agent_metric), and per-run MCP tokens that
-- identify which task run is calling /api/mcp (agent self-modification guard).

-- AlterTable
ALTER TABLE "Agent" ADD COLUMN "metricNote" TEXT;
ALTER TABLE "Agent" ADD COLUMN "metricUpdatedAt" DATETIME;

-- AlterTable
ALTER TABLE "McpToken" ADD COLUMN "taskId" TEXT;

-- CreateIndex
CREATE INDEX "McpToken_taskId_idx" ON "McpToken"("taskId");
