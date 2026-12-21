-- Inbox read / unread state, per user (docs/architecture/inbox.md "Read / unread").

-- CreateTable
CREATE TABLE "InboxRead" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "userKey" TEXT NOT NULL,
    "itemId" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "readAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateIndex
CREATE UNIQUE INDEX "InboxRead_userKey_itemId_key" ON "InboxRead"("userKey", "itemId");

-- CreateIndex
CREATE INDEX "InboxRead_userKey_readAt_idx" ON "InboxRead"("userKey", "readAt");
