import { addDays, weekStart } from "../domain/calendar.ts";
import { progressOn } from "../domain/habits.ts";
import type { ProgressData } from "../domain/habits.ts";

function weeklyCompletions(data: ProgressData, weeks: Set<string>, through: string, startsOn: number) {
  const complete = new Map<string, { habitWeek: string; message: string }>();
  if (data.habits.length === 0) return complete;
  for (const week of weeks) {
    for (let offset = 0; offset < 7; offset++) {
      const date = addDays(week, offset);
      if (date > through) break;
      for (const { habit, goal, complete: reached } of progressOn(data, date, startsOn)) {
        if (goal.period === "week" && reached) {
          const habitWeek = `${habit.id}/${week}`;
          complete.set(`${habitWeek}/${goal.effective_from}`, {
            habitWeek, message: `🏆 ${habit.name} reached its weekly goal for the week of ${week}.`,
          });
        }
      }
    }
  }
  return complete;
}

export function checkInMilestones(
  previous: ProgressData, added: ProgressData["logs"], dates: string[], startsOn: number, today: string,
) {
  const data = { ...previous, logs: [...previous.logs, ...added] };
  const touched = new Set(added.map((log) => log.habit_id));
  const weeklyHabits = new Set(data.goals.filter((goal) => goal.period === "week").map((goal) => goal.habit_id));
  const habits = data.habits.filter((habit) => touched.has(habit.id) && weeklyHabits.has(habit.id));
  const weeks = new Set(dates.map((date) => weekStart(date, startsOn)));
  // A backfill may move the completion date earlier or combine with later entries in the same week.
  const through = dates.at(-1)! > today ? dates.at(-1)! : today;
  const beforeWeek = weeklyCompletions({ ...previous, habits }, weeks, through, startsOn);
  const afterWeek = weeklyCompletions({ ...data, habits }, weeks, through, startsOn);
  const weeklyMilestones = new Map<string, string>();
  for (const [key, { habitWeek, message }] of afterWeek) {
    if (!beforeWeek.has(key)) weeklyMilestones.set(habitWeek, message);
  }
  const milestones = [...weeklyMilestones.values()];
  for (const date of dates) {
    const completeBefore = new Set(progressOn(previous, date, startsOn)
      .filter((row) => row.complete).map((row) => row.habit.id));
    const progress = progressOn(data, date, startsOn);
    for (const { habit, goal, complete } of progress) {
      if (goal.period === "day" && complete && !completeBefore.has(habit.id)) {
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
