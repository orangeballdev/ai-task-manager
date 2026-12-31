import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { isTestProcess, isThrowawayDbPath, testDatabaseProblem } from "../test-db-guard";

const ROOT = path.join(__dirname, "..", "..", "..");
// Stands in for a real database, so it can't be in a temp folder. node_modules is never committed.
const realDir = fs.mkdtempSync(path.join(ROOT, "node_modules", ".db-guard-"));
after(() => fs.rmSync(realDir, { recursive: true, force: true }));

test("test processes are recognised", () => {
  assert.equal(isTestProcess({ NODE_TEST_CONTEXT: "child-v8" }, ["node", "x.js"]), true);
  assert.equal(isTestProcess({}, ["node", "/repo/src/a.test.ts"]), true);
  assert.equal(isTestProcess({}, ["node", "/app/dist/worker.mjs"]), false);
});

test("only databases in a temp folder are throwaway", () => {
  assert.equal(isThrowawayDbPath("/tmp/ctm-x/test.db"), true);
  assert.equal(isThrowawayDbPath("/data/dev.db"), false);
  assert.equal(isThrowawayDbPath("/tmp/../data/dev.db"), false);
  assert.equal(testDatabaseProblem("/data/dev.db", false), null, "the app itself is unaffected");
  assert.match(testDatabaseProblem("/data/dev.db", true) ?? "", /createTempDatabase/);
});

// The 2026-12-31 accident: a static import opened the database before createTempDatabase() ran.
test("a test that imports the database too early can't clear a real one", () => {
  const dbPath = path.join(realDir, "real.db");
  const db = new Database(dbPath);
  db.exec("CREATE TABLE Task (id TEXT); INSERT INTO Task VALUES ('keep me')");
  db.close();
  const before = fs.readFileSync(dbPath);
  const script = path.join(realDir, "early-import.test.ts");
  fs.writeFileSync(script, `
    import { prisma } from ${JSON.stringify(path.join(ROOT, "src/lib/db"))};
    import { createTempDatabase } from ${JSON.stringify(path.join(ROOT, "src/lib/__tests__/helpers/temp-db"))};
    const tmp = createTempDatabase("ctm-guard-");
    (async () => {
      try { await prisma.task.deleteMany({}); console.log("CLEARED"); } catch (e) { console.log("REFUSED", (e as Error).message); }
      tmp.cleanup();
    })();
  `);
  const env = { ...process.env, DATABASE_URL: `file:${dbPath}` } as NodeJS.ProcessEnv;
  delete env.NODE_TEST_CONTEXT;
  const run = spawnSync(path.join(ROOT, "node_modules", ".bin", "tsx"), [script], { cwd: ROOT, env, encoding: "utf8" });
  assert.match(run.stdout, /REFUSED Refusing to open/, run.stderr);
  assert.deepEqual(fs.readFileSync(dbPath), before);
});
