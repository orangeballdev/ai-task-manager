-- Agents' calls to external MCP servers that can change something wait for approval by default
-- (src/lib/mcp-relay.ts). An ordinary global rule: edit, narrow or delete it in Settings → Rules & Permissions.
INSERT INTO "ApprovalRule" ("id", "scope", "action", "effect", "config", "note", "enabled", "updatedAt")
VALUES ('default_external_tool', 'global', 'external_tool', 'require', '{"tools":[]}', 'On by default. Add an Allowed rule for tools you trust.', true, CURRENT_TIMESTAMP);
