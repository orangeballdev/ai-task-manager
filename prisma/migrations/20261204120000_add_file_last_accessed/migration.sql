-- Files and Library files: when (and by whom — "user" or "agent") they were last accessed.
ALTER TABLE "File" ADD COLUMN "lastAccessedAt" DATETIME;
ALTER TABLE "File" ADD COLUMN "lastAccessedBy" TEXT;
ALTER TABLE "LibraryFile" ADD COLUMN "lastAccessedAt" DATETIME;
ALTER TABLE "LibraryFile" ADD COLUMN "lastAccessedBy" TEXT;
