-- Hiding now also applies to In Review. Tasks hidden in To Do before they ran kept the flag,
-- so clear it on everything that has run; otherwise finished work would vanish from the board.
UPDATE "Task" SET "hiddenOnBoard" = false
WHERE "hiddenOnBoard" = true AND "status" IN ('completed', 'no_changes', 'running', 'paused');
