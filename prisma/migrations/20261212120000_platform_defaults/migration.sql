-- Out-of-the-box platform defaults for new installs. Only fills in what's missing,
-- so installs with explicit settings (or their own teams) are left exactly as they are.

-- 1. Sign-in is off by default: no username or password needed to open the app.
--    A missing row already meant "off" (parseAuthRequired()); this just makes it
--    explicit. Installs that turned sign-in on (or were switched on by the
--    add_auth_required_setting migration) keep their 'true' row.
INSERT OR IGNORE INTO "Setting" ("key", "value") VALUES ('auth_required', 'false');

-- 2. A default "Coder" team, seeded on fresh installs only (no teams and no tasks
--    yet), so an install that deliberately deleted its teams doesn't get one back.
--    Marked as the default team; newly saved repositories run with it by default
--    (see addRepository() in src/lib/repo-service.ts).
INSERT INTO "Team" ("id", "name", "isDefault", "workload", "createdAt", "updatedAt")
SELECT 'default_coder_team', 'Coder', true, 'coding', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
WHERE NOT EXISTS (SELECT 1 FROM "Team")
  AND NOT EXISTS (SELECT 1 FROM "Task");

INSERT INTO "TeamMember" ("id", "teamId", "name", "instructions", "position", "requiresApproval", "createdAt", "updatedAt")
SELECT
    'default_coder_team_coder',
    'default_coder_team',
    'Coder',
    'Implement the task end to end: read the relevant code first, make focused changes that follow the repository''s conventions, add or update tests where it makes sense, run the project''s lint and tests, and commit your work with clear messages.',
    0,
    false,
    CURRENT_TIMESTAMP,
    CURRENT_TIMESTAMP
WHERE EXISTS (SELECT 1 FROM "Team" WHERE "id" = 'default_coder_team')
  AND NOT EXISTS (SELECT 1 FROM "TeamMember" WHERE "teamId" = 'default_coder_team');
