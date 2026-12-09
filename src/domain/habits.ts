import { addDays, weekday, weekStart } from "./calendar.ts";

export interface Owner {
  id: string;
  chat_id: string | null;
  timezone: string | null;
  week_starts_on: 0 | 1;
  ai_logging: 0 | 1;
  ai_voice: 0 | 1;
  ai_coaching: 0 | 1;
  delivery_enabled: 0 | 1;
  schedule_revision: number;
}

export interface Habit {
  id: string;
  name: string;
  unit: string;
  activities?: string[];
  active_from: string;
  archived_on: string | null;
}

export interface Goal {
  habit_id: string;
  effective_from: string;
  period: "day" | "week";
  target_milli: number;
  weekdays: number;
}

export interface HabitLog {
  id: string;
  habit_id: string;
  quantity_milli: number;
  credited_on: string;
  timezone: string;
  occurred_at: number | null;
}

export interface TrackerData {
  habits: Habit[];
  goals: Goal[];
  logs: HabitLog[];
}

export type ProgressData = Omit<TrackerData, "logs"> & {
  logs: Pick<HabitLog, "habit_id" | "credited_on" | "quantity_milli">[];
};

export interface CheckInSaved {
  saved: true;
  message: string;
}

export type HabitProgress = {
  habit: Habit;
  goal: Goal;
  total: number;
  scheduled: boolean;
  complete: boolean;
};

export function activeOn(habit: Habit, date: string) {
  return habit.active_from <= date && (habit.archived_on === null || date < habit.archived_on);
}

export function goalOn(goals: Goal[], habitId: string, date: string): Goal | undefined {
  return goals.reduce<Goal | undefined>((selected, goal) => {
    return goal.habit_id === habitId && goal.effective_from <= date &&
      (!selected || goal.effective_from > selected.effective_from) ? goal : selected;
  }, undefined);
}

export function progressOn(data: ProgressData, date: string, startsOn: number): HabitProgress[] {
  const totals = new Map<string, number>();
  const weekly = new Map<string, number>();
  const start = weekStart(date, startsOn);
  for (const log of data.logs) {
    if (log.credited_on === date) {
      totals.set(log.habit_id, (totals.get(log.habit_id) ?? 0) + log.quantity_milli);
    }
    if (start <= log.credited_on && log.credited_on <= date) {
      weekly.set(log.habit_id, (weekly.get(log.habit_id) ?? 0) + log.quantity_milli);
    }
  }
  return data.habits.flatMap((habit) => {
    const goal = goalOn(data.goals, habit.id, date);
    if (!goal || !activeOn(habit, date)) return [];
    const total = (goal.period === "week" ? weekly : totals).get(habit.id) ?? 0;
    return [{
      habit,
      goal,
      total,
      scheduled: (goal.weekdays & (1 << weekday(date))) !== 0,
      complete: total >= goal.target_milli,
    }];
  });
}

export function currentStreak(data: TrackerData, habit: Habit, today: string, startsOn: number): number {
  let date = habit.archived_on && habit.archived_on <= today ? addDays(habit.archived_on, -1) : today;
  const singleHabit = {
    habits: [habit],
    goals: data.goals.filter((goal) => goal.habit_id === habit.id),
    logs: data.logs.filter((log) => log.habit_id === habit.id),
  };
  const logsByDate = new Map<string, HabitLog[]>();
  for (const log of singleHabit.logs) {
    const dayLogs = logsByDate.get(log.credited_on) ?? [];
    dayLogs.push(log);
    logsByDate.set(log.credited_on, dayLogs);
  }
  let lastWeek = "";
  let weeklyProgress: HabitLog[] = [];
  let streak = 0;
  while (date >= habit.active_from) {
    const week = weekStart(date, startsOn);
    if (week !== lastWeek) {
      weeklyProgress = Array.from({ length: 7 }, (_, day) => logsByDate.get(addDays(week, day)) ?? []).flat();
      lastWeek = week;
    }
    const [progress] = progressOn({ ...singleHabit, logs: weeklyProgress }, date, startsOn);
    if (progress?.scheduled) {
      if (progress.complete) streak++;
      else if (date !== today) break;
    }
    date = addDays(date, -1);
  }
  return streak;
}

export function weekReport(data: TrackerData, date: string, today: string, startsOn: number) {
  const start = weekStart(date, startsOn);
  return Array.from({ length: 7 }, (_, day) => {
    const date = addDays(start, day);
    const scheduled = progressOn(data, date, startsOn).filter((progress) => progress.scheduled);
    return {
      date,
      completed: scheduled.filter((progress) => progress.complete).length,
      partial: scheduled.filter((progress) => !progress.complete && progress.total > 0 && date <= today).length,
      missed: scheduled.filter((progress) => progress.total === 0 && date < today).length,
      scheduled: scheduled.length,
    };
  });
}
