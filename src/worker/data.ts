import { isLocalDate, isTimezone } from "../domain/calendar.ts";
import { activeOn } from "../domain/habits.ts";
import type { Goal, Habit, HabitLog, Owner, TrackerData } from "../domain/habits.ts";

const MAX_QUANTITY = 1_000_000;
const TIMEZONE_ERROR = "Enter an IANA timezone such as Asia/Jerusalem.";

export class InputError extends Error {}

export interface HabitInput {
  name: unknown;
  unit: unknown;
  period: unknown;
  target: unknown;
  weekdays: unknown;
}

export interface LogInput {
  habitId: unknown;
  quantity: unknown;
  date: unknown;
  timezone: string;
  occurredAt: number | null;
}

export type LogEvent = {
  habitId: string;
  quantityMilli: number;
  date: string;
  timezone: string;
  occurredAt: number | null;
};

function label(value: unknown, name: string, max: number): string {
  if (typeof value !== "string") throw new InputError(`Enter a ${name}.`);
  const trimmed = value.trim().normalize("NFKC");
  if (!trimmed || trimmed.length > max || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new InputError(`Enter a ${name} between 1 and ${max} characters.`);
  }
  return trimmed;
}

export function quantityMilli(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) ||
    value < 0.001 || value > MAX_QUANTITY || value !== Number(value.toFixed(3))) {
    throw new InputError("Enter a positive quantity up to 1,000,000 with at most three decimal places.");
  }
  return Math.round(value * 1000);
}

export function readOwner(db: D1Database, ownerId: string) {
  return db.prepare("SELECT * FROM owners WHERE id = ?").bind(ownerId).first<Owner>();
}

export async function startOwner(db: D1Database, ownerId: string, chatId: string) {
  await db.prepare(`
    INSERT INTO owners (id, chat_id) VALUES (?, ?)
    ON CONFLICT (id) DO UPDATE SET chat_id = excluded.chat_id WHERE chat_id IS NOT excluded.chat_id
  `).bind(ownerId, chatId).run();
}

export async function savePreferences(
  db: D1Database,
  ownerId: string,
  timezone: unknown,
  startsOn: unknown,
) {
  if (!isTimezone(timezone)) throw new InputError(TIMEZONE_ERROR);
  if (startsOn !== 0 && startsOn !== 1) throw new InputError("Choose Sunday or Monday.");
  await db.prepare(`
    UPDATE owners SET timezone = ?, week_starts_on = ? WHERE id = ?
  `).bind(timezone, startsOn, ownerId).run();
}

export async function saveTelegramTimezone(
  db: D1Database, ownerId: string, timezone: unknown, updateId: number, now: number,
) {
  if (!isTimezone(timezone)) throw new InputError(TIMEZONE_ERROR);
  const id = crypto.randomUUID();
  const [receipt] = await db.batch([
    db.prepare(`
      INSERT INTO submissions (id, owner_id, source, source_key, state, interpretation, created_at)
      SELECT ?, id, 'telegram', ?, 'complete', '[]', ? FROM owners WHERE id = ?
      ON CONFLICT (owner_id, source, source_key) DO NOTHING
    `).bind(id, `timezone:${updateId}`, now, ownerId),
    db.prepare(`
      UPDATE owners SET timezone = ?
      WHERE id = ? AND EXISTS (SELECT 1 FROM submissions WHERE id = ? AND owner_id = owners.id)
    `).bind(timezone, ownerId, id),
  ]);
  return receipt.meta.changes === 1;
}

export async function trackerData(db: D1Database, ownerId: string): Promise<TrackerData> {
  const [habits, goals, logs] = await db.batch([
    db.prepare("SELECT id, name, unit, active_from, archived_on FROM habits WHERE owner_id = ? ORDER BY name_key").bind(ownerId),
    db.prepare("SELECT habit_id, effective_from, period, target_milli, weekdays FROM habit_goals WHERE owner_id = ?").bind(ownerId),
    db.prepare(`
      SELECT id, habit_id, quantity_milli, credited_on, timezone, occurred_at
      FROM habit_logs WHERE owner_id = ? ORDER BY credited_on DESC, occurred_at DESC, id
    `).bind(ownerId),
  ]);
  return { habits: habits.results as Habit[], goals: goals.results as Goal[], logs: logs.results as HabitLog[] };
}

export async function saveHabit(db: D1Database, ownerId: string, day: string, input: HabitInput, id?: string) {
  const name = label(input.name, "habit name", 80);
  const nameKey = name.toLowerCase();
  const unit = label(input.unit, "unit", 24);
  const { period, weekdays } = input;
  const target = quantityMilli(input.target);
  if ((period !== "day" && period !== "week") || typeof weekdays !== "number" ||
    !Number.isInteger(weekdays) || weekdays < 1 || weekdays > 127) {
    throw new InputError("Choose daily or weekly and at least one scheduled weekday.");
  }
  const habitId = id ?? crypto.randomUUID();
  if (id) {
    const habit = await db.prepare(`
      SELECT unit, archived_on, active_from FROM habits WHERE owner_id = ? AND id = ?
    `).bind(ownerId, id).first<Habit>();
    if (!habit || habit.archived_on || habit.active_from > day) throw new InputError("This habit is unavailable.");
    if (habit.unit !== unit) throw new InputError("Create a new habit to use a different unit.");
  }
  const statement = id
    ? db.prepare("UPDATE habits SET name = ?, name_key = ? WHERE owner_id = ? AND id = ? AND archived_on IS NULL")
      .bind(name, nameKey, ownerId, habitId)
    : db.prepare("INSERT INTO habits (id, owner_id, name, name_key, unit, active_from) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(habitId, ownerId, name, nameKey, unit, day);
  try {
    const [, goal] = await db.batch([
      statement,
      db.prepare(`
        INSERT INTO habit_goals (owner_id, habit_id, effective_from, period, target_milli, weekdays)
        SELECT owner_id, id, ?, ?, ?, ? FROM habits WHERE owner_id = ? AND id = ? AND archived_on IS NULL
        ON CONFLICT (owner_id, habit_id, effective_from) DO UPDATE SET
          period = excluded.period, target_milli = excluded.target_milli, weekdays = excluded.weekdays
      `).bind(day, period, target, weekdays, ownerId, habitId),
    ]);
    if (goal.meta.changes !== 1) throw new InputError("This habit is unavailable.");
  } catch (error) {
    if (error instanceof Error && error.message.includes("UNIQUE constraint failed: habits.owner_id, habits.name_key")) {
      throw new InputError("An active habit already uses that name.");
    }
    throw error;
  }
  return habitId;
}

export async function archiveHabit(db: D1Database, ownerId: string, id: string, day: string) {
  await db.prepare(`
    UPDATE habits SET archived_on = max(active_from, ?)
    WHERE owner_id = ? AND id = ? AND archived_on IS NULL
  `).bind(day, ownerId, id).run();
}

export function validateLog(habits: Habit[], input: LogInput, today: string): LogEvent {
  const habit = habits.find(({ id }) => id === input.habitId);
  if (!habit || !isLocalDate(input.date) || input.date > today || !activeOn(habit, input.date)) {
    throw new InputError("Choose a date when the habit was active, up to today.");
  }
  return {
    habitId: habit.id, quantityMilli: quantityMilli(input.quantity),
    date: input.date, timezone: input.timezone, occurredAt: input.occurredAt,
  };
}

export function logInserts(
  db: D1Database, ownerId: string, submissionId: string, events: LogEvent[],
) {
  return events.map((event, index) => db.prepare(`
    INSERT INTO habit_logs (
      id, owner_id, habit_id, submission_id, event_index, quantity_milli, credited_on, timezone, occurred_at
    )
    SELECT ?, owner_id, ?, id, ?, ?, ?, ?, ? FROM submissions
    WHERE owner_id = ? AND id = ? AND state = 'accepted'
  `).bind(`${submissionId}.${index}`, event.habitId, index, event.quantityMilli, event.date,
    event.timezone, event.occurredAt, ownerId, submissionId));
}

export async function writeSubmission(
  db: D1Database, ownerId: string, source: "telegram" | "dashboard", sourceKey: string,
  events: LogEvent[], now: number, requiresConsent = false,
): Promise<boolean> {
  if (events.length < 1 || events.length > 8) throw new InputError("Log one to eight events at a time.");
  for (const event of events) {
    if (!isLocalDate(event.date) || !isTimezone(event.timezone) ||
      !Number.isInteger(event.quantityMilli) || event.quantityMilli < 1 || event.quantityMilli > MAX_QUANTITY * 1000 ||
      (event.occurredAt !== null && !Number.isSafeInteger(event.occurredAt))) {
      throw new InputError("Invalid check-in event.");
    }
  }
  const id = crypto.randomUUID();
  const interpretation = JSON.stringify(events);
  const eligibleJob = `
    SELECT 1 FROM language_jobs j JOIN owners o ON o.id = j.owner_id
    WHERE j.owner_id = ? AND j.update_id = ? AND j.state = 'accepted' AND j.expires_at > ? AND o.ai_logging = 1
  `;
  const results = await db.batch([
    db.prepare(`
      INSERT INTO submissions (id, owner_id, source, source_key, state, interpretation, created_at)
      SELECT ?, ?, ?, ?, 'accepted', ?, ?
      WHERE (? = 0 OR EXISTS (${eligibleJob})) AND NOT EXISTS (
        SELECT 1 FROM json_each(?) AS event
        LEFT JOIN habits h ON h.id = json_extract(event.value, '$.habitId') AND h.owner_id = ?
        WHERE h.id IS NULL OR h.active_from > json_extract(event.value, '$.date')
          OR h.archived_on <= json_extract(event.value, '$.date')
      )
      ON CONFLICT (owner_id, source, source_key) DO NOTHING
    `).bind(id, ownerId, source, sourceKey, interpretation, now, Number(requiresConsent), ownerId,
      sourceKey, now, interpretation, ownerId),
    ...logInserts(db, ownerId, id, events),
    db.prepare("UPDATE submissions SET state = 'complete' WHERE owner_id = ? AND id = ?").bind(ownerId, id),
  ]);
  if (results[0].meta.changes === 1) return true;
  const existing = await db.prepare(
    "SELECT 1 FROM submissions WHERE owner_id = ? AND source = ? AND source_key = ?",
  ).bind(ownerId, source, sourceKey).first();
  if (existing) return false;
  if (requiresConsent && !await db.prepare(eligibleJob).bind(ownerId, sourceKey, now).first()) {
    throw new InputError("AI logging is no longer authorized for this entry.");
  }
  throw new InputError("A habit is no longer available for the chosen date.");
}

export async function correctLog(
  db: D1Database, ownerId: string, id: string, quantity: unknown, date: unknown, today: string,
) {
  const dateError = "Choose a date when the habit was active, up to today.";
  if (!isLocalDate(date) || date > today) throw new InputError(dateError);
  const result = await db.prepare(`
    UPDATE habit_logs
    SET quantity_milli = ?, occurred_at = CASE WHEN credited_on = ? THEN occurred_at ELSE NULL END,
      credited_on = ?
    WHERE owner_id = ? AND id = ?
      AND (credited_on = ? OR EXISTS (
        SELECT 1 FROM habits h WHERE h.owner_id = habit_logs.owner_id AND h.id = habit_logs.habit_id
          AND h.active_from <= ? AND (h.archived_on IS NULL OR h.archived_on > ?)
      ))
  `).bind(quantityMilli(quantity), date, date, ownerId, id, date, date, date).run();
  if (result.meta.changes === 0) {
    const log = await db.prepare("SELECT 1 FROM habit_logs WHERE owner_id = ? AND id = ?").bind(ownerId, id).first();
    throw new InputError(log ? dateError : "This entry is unavailable.");
  }
}

export async function removeLog(db: D1Database, ownerId: string, id: string) {
  await db.prepare("DELETE FROM habit_logs WHERE owner_id = ? AND id = ?").bind(ownerId, id).run();
}
