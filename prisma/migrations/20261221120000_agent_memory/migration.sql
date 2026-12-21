-- Agent memory (src/lib/agent-memory.ts): pinned facts + capped, expiring learned notes replace
-- the free-text Agent.memory the planning runs used to rewrite.

-- CreateTable
CREATE TABLE "AgentMemoryNote" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "agentId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'active',
    "text" TEXT NOT NULL,
    "reason" TEXT,
    "cycleId" TEXT,
    "lastUsedCycle" INTEGER NOT NULL DEFAULT 0,
    "lastUsedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "AgentMemoryNote_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "Agent" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE INDEX "AgentMemoryNote_agentId_kind_status_idx" ON "AgentMemoryNote"("agentId", "kind", "status");

-- AlterTable
ALTER TABLE "Agent" ADD COLUMN "memoryCapTokens" INTEGER NOT NULL DEFAULT 2000;
ALTER TABLE "Agent" ADD COLUMN "memoryExpiryCycles" INTEGER NOT NULL DEFAULT 10;
ALTER TABLE "Agent" ADD COLUMN "memoryCycle" INTEGER NOT NULL DEFAULT 0;

-- Keep what an agent already remembered: its old free-text memory becomes one pending learned
-- note (kept whole, ≤ 4000 chars), so the user approves, shortens or discards it like any other proposal.
INSERT INTO "AgentMemoryNote" ("id", "agentId", "kind", "status", "text", "reason", "updatedAt")
SELECT 'mig' || lower(hex(randomblob(11))), "id", 'learned', 'pending', trim("memory"),
       'Carried over from the agent''s previous free-text memory.', CURRENT_TIMESTAMP
FROM "Agent" WHERE trim("memory") <> '';

-- AlterTable
ALTER TABLE "Agent" DROP COLUMN "memory";
