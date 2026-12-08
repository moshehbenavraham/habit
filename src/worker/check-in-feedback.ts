import { weekStart } from "../domain/calendar.ts";
import { progressOn } from "../domain/habits.ts";
import type { HabitLog, TrackerData } from "../domain/habits.ts";

export function checkInMilestones(data: TrackerData, submissionId: string, dates: string[], startsOn: number) {
  const submitted = (log: HabitLog) => log.id.startsWith(`${submissionId}.`);
  const added = data.logs.filter(submitted);
  // Removing this submission from the transaction snapshot gives the progress just before it was saved.
  const previous = { ...data, logs: data.logs.filter((log) => !submitted(log)) };
  const milestones: string[] = [];
  const celebratedWeeks = new Set<string>();
  for (const date of dates) {
    const completeBefore = new Set(progressOn(previous, date, startsOn)
      .filter((row) => row.complete).map((row) => row.habit.id));
    const progress = progressOn(data, date, startsOn);
    for (const { habit, goal, complete } of progress) {
      if (!complete || completeBefore.has(habit.id) ||
        !added.some((log) => log.credited_on === date && log.habit_id === habit.id)) continue;
      if (goal.period === "week") {
        const start = weekStart(date, startsOn);
        const key = `${habit.id}/${start}/${goal.effective_from}`;
        if (celebratedWeeks.has(key)) continue;
        celebratedWeeks.add(key);
        milestones.push(`🏆 ${habit.name} reached its weekly goal for the week of ${start}.`);
      } else {
        milestones.push(`🏆 ${habit.name} complete for ${date}.`);
      }
    }

    const scheduled = progress.filter((row) => row.scheduled);
    if (scheduled.length > 0 && scheduled.every((row) => row.complete) &&
      scheduled.some((row) => !completeBefore.has(row.habit.id))) {
      milestones.push(`🎉 You did it! You completed every habit scheduled for ${date}. Take a moment to enjoy it!`);
    }
  }
  return milestones;
}

export function checkInMessage(confirmation: string, milestones: string[] = []) {
  return [`✅ ${confirmation}`, ...milestones].join("\n");
}
