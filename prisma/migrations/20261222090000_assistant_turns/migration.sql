-- Background chat turns (src/lib/assistant-turns.ts): a turn runs on the server whatever the
-- client does, and records every event it streams so a client can reattach mid-turn.

-- The turn whose progress the stored history reflects, and the last event of it included.
ALTER TABLE "AssistantConversation" ADD COLUMN "turnId" TEXT;
ALTER TABLE "AssistantConversation" ADD COLUMN "turnSeq" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "AssistantTurn" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "conversationId" TEXT NOT NULL,
    "generation" INTEGER NOT NULL DEFAULT 0,
    "kind" TEXT NOT NULL DEFAULT 'message',
    "status" TEXT NOT NULL DEFAULT 'running',
    "runningKey" TEXT,
    "error" TEXT,
    "lastSeq" INTEGER NOT NULL DEFAULT 0,
    "stopRequested" BOOLEAN NOT NULL DEFAULT false,
    "heartbeatAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" DATETIME,
    CONSTRAINT "AssistantTurn_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "AssistantConversation" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "AssistantTurnEvent" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "turnId" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "data" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AssistantTurnEvent_turnId_fkey" FOREIGN KEY ("turnId") REFERENCES "AssistantTurn" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "AssistantTurn_runningKey_key" ON "AssistantTurn"("runningKey");

-- CreateIndex
CREATE INDEX "AssistantTurn_conversationId_startedAt_idx" ON "AssistantTurn"("conversationId", "startedAt");

-- CreateIndex
CREATE UNIQUE INDEX "AssistantTurnEvent_turnId_seq_key" ON "AssistantTurnEvent"("turnId", "seq");
