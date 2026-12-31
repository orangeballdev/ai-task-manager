import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import { PrismaClient } from "../generated/prisma/client";
import path from "path";
import fs from "fs";
import { ensureSqliteWalMode } from "./sqlite-pragmas";
import { withDbTelemetry } from "./db-telemetry";
import { getDbPath } from "./db-path";
import { refusedDatabase, testDatabaseProblem } from "./test-db-guard";

export { getDbPath };

function createClient() {
  const resolvedPath = getDbPath();
  const problem = testDatabaseProblem(resolvedPath);
  if (problem) return refusedDatabase(problem);
  const dir = path.dirname(resolvedPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  ensureSqliteWalMode(resolvedPath);
  const adapter = new PrismaBetterSqlite3({ url: resolvedPath });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return withDbTelemetry(new (PrismaClient as any)({ adapter }));
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const globalForPrisma = globalThis as unknown as { prisma: any };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const prisma: any = globalForPrisma.prisma || createClient();

if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = prisma;
