-- Which task's agent saved a Library file (null = uploaded by the user).
ALTER TABLE "LibraryFile" ADD COLUMN "sourceTaskId" TEXT;
