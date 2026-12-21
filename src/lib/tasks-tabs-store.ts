// The DB half of the Tasks tabs (src/lib/tasks-tabs.ts).
import { prisma } from "./db";

/** What the tabs need: whether the board is on, and enabled schedules + waiting one-off tasks. */
export async function loadTasksTabs(now = new Date()): Promise<{ boardEnabled: boolean; scheduledCount: number }> {
  const [board, schedules, upcoming] = await Promise.all([
    prisma.setting.findUnique({ where: { key: "task_board_enabled" } }),
    prisma.task.count({ where: { isRecurringTemplate: true, isEnabled: true } }),
    prisma.task.count({ where: { isRecurringTemplate: false, status: "pending", scheduledFor: { gt: now } } }),
  ]);
  return { boardEnabled: board?.value !== "false", scheduledCount: schedules + upcoming };
}
