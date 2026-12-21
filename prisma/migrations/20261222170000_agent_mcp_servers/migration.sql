-- MCP servers (Settings → MCP Servers) attached to an agent: JSON array of McpServer ids. Its runs
-- get them in addition to the servers enabled for every task, even while one is switched off.
ALTER TABLE "Agent" ADD COLUMN "mcpServers" TEXT;
