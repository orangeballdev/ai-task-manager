-- Agents have no money limits: drop the USD budgets (token budgets stay).
ALTER TABLE "Agent" DROP COLUMN "budgetCycleUsd";
ALTER TABLE "Agent" DROP COLUMN "budgetWeekUsd";
ALTER TABLE "Agent" DROP COLUMN "budgetGoalUsd";
