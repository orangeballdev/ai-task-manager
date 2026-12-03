-- MCP servers: per-server guardrails for agents, and the result of the last connection test.
ALTER TABLE "McpServer" ADD COLUMN "guardrails" TEXT;
ALTER TABLE "McpServer" ADD COLUMN "lastTestStatus" TEXT;
ALTER TABLE "McpServer" ADD COLUMN "lastTestMessage" TEXT;
ALTER TABLE "McpServer" ADD COLUMN "lastTestedAt" DATETIME;
