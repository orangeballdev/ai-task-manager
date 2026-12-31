import path from "path";

/** Resolves the on-disk path of the SQLite database file, honoring DATABASE_URL. */
export function getDbPath(): string {
  const rawUrl = process.env.DATABASE_URL ?? "file:./data/dev.db";
  const filePath = rawUrl.startsWith("file:") ? rawUrl.slice(5) : rawUrl;
  return path.resolve(filePath);
}
