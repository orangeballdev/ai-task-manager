-- An agent's request for missing tools (see src/lib/agent-packages.ts).
ALTER TABLE "Task" ADD COLUMN "toolRequest" TEXT;
