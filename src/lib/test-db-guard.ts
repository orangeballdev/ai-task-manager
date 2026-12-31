/**
 * Tests clear whole tables, so a test process may only open a throwaway database. db.ts opens the
 * database when it is first imported: a test that imports it (even indirectly) before calling
 * createTempDatabase() would otherwise run against whatever DATABASE_URL points at.
 */
import fs from "fs";
import os from "os";
import path from "path";

export function isTestProcess(env: Record<string, string | undefined> = process.env, argv: readonly string[] = process.argv): boolean {
  return Boolean(env.NODE_TEST_CONTEXT) || /\.test\.[cm]?[jt]sx?$/.test(argv[1] ?? "");
}

function realPath(p: string): string {
  try {
    return fs.realpathSync(/*turbopackIgnore: true*/ p);
  } catch {
    return path.resolve(/*turbopackIgnore: true*/ p);
  }
}

export function isThrowawayDbPath(dbPath: string): boolean {
  // The file itself too: a link in a temp folder may point at a real database.
  const file = fs.existsSync(/*turbopackIgnore: true*/ dbPath) ? realPath(dbPath) : path.join(realPath(path.dirname(dbPath)), path.basename(dbPath));
  return [os.tmpdir(), "/tmp", "/dev/shm"].some((root) => file.startsWith(realPath(root) + path.sep));
}

/** Why this process may not open `dbPath`, or null when it may. */
export function testDatabaseProblem(dbPath: string, isTest: boolean = isTestProcess()): string | null {
  if (!isTest || isThrowawayDbPath(dbPath)) return null;
  return (
    `Refusing to open ${dbPath} from a test: tests clear tables and may only use a throwaway database. ` +
    "Call createTempDatabase() before anything imports src/lib/db.ts, and load modules that use it with await import()."
  );
}

/**
 * Stands in for the Prisma client. Importing it is harmless, since many tests load modules that
 * mention the database without using it; the first use throws.
 */
export function refusedDatabase(problem: string): unknown {
  return new Proxy({}, {
    get(_, key) {
      if (typeof key === "symbol" || key === "then") return undefined;
      throw new Error(problem);
    },
  });
}
