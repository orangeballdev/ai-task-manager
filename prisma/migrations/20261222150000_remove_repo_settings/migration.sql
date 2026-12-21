-- Per-repository default connectors, suggested-task scans and repository-scoped approval rules
-- were removed (agents own proposing work, connectors and guardrails now).
--
-- No columns or tables are dropped, on purpose:
-- * Repository settings (defaultConnectors, suggestionsEnabled, suggestionsSchedule,
--   suggestionsMaxProposals) live in the `saved_repo_presets` Setting JSON, not in columns. Reads
--   ignore the old keys; src/lib/repo-settings-removal-runtime.ts rewrites the JSON once without them.
-- * ApprovalRule.scopeKey / repoUrl are what the one-time conversion of the old repository rules
--   reads (to find the agents working in each repo). That conversion can't be done in SQL — it
--   needs normalizeScope() on every URL and each agent's repos JSON — so it runs in TypeScript
--   right after this migration (worker start-up and before any rule read), and the columns must
--   still be there. New rules leave them empty; they can be dropped in a later release.
-- * SuggestionScan and TaskProposal.scanId are kept as the history of proposals the old scans made;
--   those proposals can still be accepted or dismissed. Dropping them would mean rebuilding
--   TaskProposal (SQLite can't drop a foreign-key column in place) for no gain.
--
-- What this migration does: closes scans that were still in flight and cancels their scan tasks
-- that hadn't started, since nothing processes a scan's output any more. Their proposals stay.

-- Scan tasks that never started: cancelled, with a line in their log.
INSERT INTO "TaskLog" ("id", "taskId", "content", "level", "createdAt")
SELECT 'mig' || lower(hex(randomblob(10))), "Task"."id",
       'Cancelled: per-repository suggestion scans were removed (agents propose tasks now).', 'system', CURRENT_TIMESTAMP
FROM "Task"
WHERE "Task"."status" IN ('pending', 'paused', 'throttled', 'awaiting_approval')
  AND "Task"."id" IN (SELECT "taskId" FROM "SuggestionScan" WHERE "status" IN ('running', 'processing') AND "taskId" IS NOT NULL);

UPDATE "Task" SET "status" = 'killed'
WHERE "status" IN ('pending', 'paused', 'throttled', 'awaiting_approval')
  AND "id" IN (SELECT "taskId" FROM "SuggestionScan" WHERE "status" IN ('running', 'processing') AND "taskId" IS NOT NULL);

UPDATE "SuggestionScan"
SET "status" = 'failed',
    "error" = 'Per-repository suggestion scans were removed; agents propose tasks now.',
    "finishedAt" = CURRENT_TIMESTAMP
WHERE "status" IN ('running', 'processing');
