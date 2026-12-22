-- MCP tokens and OAuth grants remember the account that created / approved them, so the chat
-- tools (list_chats, get_chat, send_chat_message) reach that account's assistant chats.
-- Existing rows stay null (owner unknown): with sign-in off they reach the chats started while
-- signed out, as before; with sign-in required they can't reach any chat until they're
-- recreated (Settings → MCP) or the OAuth client signs in again.
ALTER TABLE "McpToken" ADD COLUMN "createdByUserId" TEXT;
ALTER TABLE "OAuthAuthCode" ADD COLUMN "createdByUserId" TEXT;
