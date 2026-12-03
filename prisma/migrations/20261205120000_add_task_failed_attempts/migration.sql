-- Agent runs that failed or timed out since the task last succeeded (Smart Model & Effort Picker).
ALTER TABLE "Task" ADD COLUMN "failedAttempts" INTEGER NOT NULL DEFAULT 0;
