import { addDays, isLocalDate, isTimezone, localDate } from "../domain/calendar.ts";
import { activeOn } from "../domain/habits.ts";
import type { Goal, Habit, HabitLog, Owner, ProgressData, TrackerData } from "../domain/habits.ts";
import { checkInMilestones } from "./check-in-feedback.ts";

const MAX_QUANTITY = 1_000_000;

export class InputError extends Error {}
export class ActivitiesChangedError extends InputError {}
export class DeletedSessionError extends Error {}
export const REOPEN_TRACKER = "Reopen the Mini App from Telegram to continue.";

export interface HabitInput {
  name: unknown;
  unit: unknown;
  period: unknown;
  target: unknown;
  weekdays: unknown;
  activities?: unknown;
  expectedActivities?: unknown;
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

export function activityEntry(value: unknown) {
  if (typeof value !== "string" || !value.isWellFormed()) throw new InputError("Enter each activity as text.");
  const phrase = value.trim();
  if (phrase.length > 80) throw new InputError("Enter an activity between 1 and 80 characters.");
  // Preserve the entered spelling. Normalize the key for comparison and deduplication.
  return { key: label(phrase, "activity", 80).toLowerCase(), phrase };
}

function habitActivities(value: unknown) {
  if (!Array.isArray(value) || value.length > 8) throw new InputError("Enter up to eight activities.");
  const entries = new Map<string, ReturnType<typeof activityEntry>>();
  for (const item of value) {
    const entry = activityEntry(item);
    if (!entries.has(entry.key)) entries.set(entry.key, entry);
  }
  return [...entries.values()];
}

type HabitRow = Omit<Habit, "activities"> & { activities: string };

function habitFromRow(row: HabitRow): Habit {
  return { ...row, activities: (JSON.parse(row.activities) as { phrase: string }[]).map(({ phrase }) => phrase) };
}

export function quantityMilli(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) ||
    value < 0.001 || value > MAX_QUANTITY || value !== Number(value.toFixed(3))) {
    throw new InputError("Enter a positive quantity up to 1,000,000 with at most three decimal places.");
  }
  return Math.round(value * 1000);
}

export const AFTER_DELETION = "NOT EXISTS (SELECT 1 FROM deletion_checkpoint WHERE id = 1 AND deleted_at >= ?)";

function sessionQuery(db: D1Database, issuedAt: number) {
  return db.prepare(`SELECT 1 WHERE ${AFTER_DELETION}`).bind(issuedAt);
}

export async function isAfterDeletion(db: D1Database, sentAt: number) {
  return !!await sessionQuery(db, sentAt).first();
}

export async function requireCurrentSession(db: D1Database, issuedAt: number | null) {
  if (issuedAt !== null && !await isAfterDeletion(db, issuedAt)) throw new DeletedSessionError(REOPEN_TRACKER);
}

function ownerQuery(db: D1Database, ownerId: string) {
  return db.prepare("SELECT * FROM owners WHERE id = ?").bind(ownerId);
}

export function readOwner(db: D1Database, ownerId: string) {
  return ownerQuery(db, ownerId).first<Owner>();
}

export async function startOwner(db: D1Database, ownerId: string, chatId: string, sentAt = Date.now()) {
  await db.prepare(`
    INSERT INTO owners (id, chat_id) SELECT ?, ?
    WHERE ${AFTER_DELETION}
    ON CONFLICT (id) DO UPDATE SET chat_id = excluded.chat_id, delivery_enabled = 1
    WHERE chat_id IS NOT excluded.chat_id OR delivery_enabled = 0
  `).bind(ownerId, chatId, sentAt).run();
}

export async function readHabits(db: D1Database, ownerId: string) {
  const { results } = await habitQuery(db, ownerId).all<HabitRow>();
  return results.map(habitFromRow);
}

function habitQuery(db: D1Database, ownerId: string) {
  return db.prepare("SELECT id, name, unit, active_from, archived_on, activities FROM habits WHERE owner_id = ? ORDER BY name_key")
    .bind(ownerId);
}

function goalQuery(db: D1Database, ownerId: string) {
  return db.prepare("SELECT habit_id, effective_from, period, target_milli, weekdays FROM habit_goals WHERE owner_id = ?")
    .bind(ownerId);
}

function trackerQueries(db: D1Database, ownerId: string, from = "0000-01-01", through = "9999-12-31") {
  return [
    habitQuery(db, ownerId),
    goalQuery(db, ownerId),
    db.prepare(`
      SELECT id, habit_id, quantity_milli, credited_on, timezone, occurred_at
      FROM habit_logs WHERE owner_id = ? AND credited_on BETWEEN ? AND ? ORDER BY credited_on DESC, occurred_at DESC, id
    `).bind(ownerId, from, through),
  ];
}

function trackerResults([habits, goals, logs]: D1Result[]): TrackerData {
  return { habits: (habits.results as HabitRow[]).map(habitFromRow), goals: goals.results as Goal[], logs: logs.results as HabitLog[] };
}

export async function trackerData(db: D1Database, ownerId: string, from?: string, through?: string) {
  return trackerResults(await db.batch(trackerQueries(db, ownerId, from, through)));
}

export async function trackerSnapshot(
  db: D1Database, ownerId: string, issuedAt: number, schedules: D1PreparedStatement,
) {
  const [session, owners, scheduleRows, ...tracker] = await db.batch([
    sessionQuery(db, issuedAt),
    ownerQuery(db, ownerId),
    schedules,
    ...trackerQueries(db, ownerId),
  ]);
  if (!session.results.length) return { status: "deleted" } as const;
  const owner = owners.results[0] as Owner | undefined;
  if (!owner?.chat_id) return { status: "unpaired" } as const;
  return { status: "ready", owner, data: trackerResults(tracker), schedules: scheduleRows.results } as const;
}

export async function saveHabit(
  db: D1Database, ownerId: string, day: string, input: HabitInput, id?: string, issuedAt: number | null = null,
) {
  const name = label(input.name, "habit name", 80);
  const nameKey = name.toLowerCase();
  const unit = label(input.unit, "unit", 24);
  const { period, weekdays } = input;
  const target = quantityMilli(input.target);
  const activities = input.activities === undefined ? null : JSON.stringify(habitActivities(input.activities));
  const expectedActivities = input.expectedActivities === undefined
    ? null : JSON.stringify(habitActivities(input.expectedActivities));
  if (id && activities !== null && expectedActivities === null) {
    throw new InputError("Include the previous activity list when changing activities.");
  }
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
    ? db.prepare(`
      UPDATE habits SET name = ?, name_key = ?, activities = coalesce(?, activities)
      WHERE owner_id = ? AND id = ? AND archived_on IS NULL AND ${AFTER_DELETION}
        AND (? IS NULL OR activities = ?)
    `).bind(name, nameKey, activities, ownerId, habitId, issuedAt, expectedActivities, expectedActivities)
    : db.prepare(`
      INSERT INTO habits (id, owner_id, name, name_key, unit, active_from, activities)
      SELECT ?, ?, ?, ?, ?, ?, coalesce(?, '[]') WHERE ${AFTER_DELETION}
    `).bind(habitId, ownerId, name, nameKey, unit, day, activities, issuedAt);
  try {
    const [habit, goal] = await db.batch([
      statement,
      db.prepare(`
        INSERT INTO habit_goals (owner_id, habit_id, effective_from, period, target_milli, weekdays)
        SELECT owner_id, id, ?, ?, ?, ? FROM habits
        WHERE owner_id = ? AND id = ? AND archived_on IS NULL AND ${AFTER_DELETION} AND changes() = 1
        ON CONFLICT (owner_id, habit_id, effective_from) DO UPDATE SET
          period = excluded.period, target_milli = excluded.target_milli, weekdays = excluded.weekdays
      `).bind(day, period, target, weekdays, ownerId, habitId, issuedAt),
    ]);
    if (goal.meta.changes !== 1) {
      await requireCurrentSession(db, issuedAt);
      if (habit.meta.changes === 0 && id && expectedActivities !== null) {
        throw new ActivitiesChangedError("Activities changed. Copy any edits you want to keep, then cancel and reopen the habit.");
      }
      throw new InputError("This habit is unavailable.");
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes("UNIQUE constraint failed: habits.owner_id, habits.name_key")) {
      throw new InputError("An active habit already uses that name.");
    }
    throw error;
  }
  return habitId;
}

export async function archiveHabit(
  db: D1Database, ownerId: string, id: string, day: string, issuedAt: number | null = null,
) {
  const [archived, canceled] = await db.batch([
    db.prepare(`
      UPDATE habits SET archived_on = max(active_from, ?)
      WHERE owner_id = ? AND id = ? AND archived_on IS NULL AND ${AFTER_DELETION}
    `).bind(day, ownerId, id, issuedAt),
    db.prepare(`
      UPDATE schedules SET enabled = 0, canceled = 1, revision = revision + 1
      WHERE owner_id = ? AND habit_id = ? AND canceled = 0 AND ${AFTER_DELETION}
    `).bind(ownerId, id, issuedAt),
    db.prepare("UPDATE owners SET schedule_revision = schedule_revision + 1 WHERE id = ? AND changes() > 0").bind(ownerId),
  ]);
  if (archived.meta.changes === 0 && canceled.meta.changes === 0) await requireCurrentSession(db, issuedAt);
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

export type SelectedActivity = { unit: string; activity: string | null };
type SavedSubmission = { milestones: string[]; habit?: Habit };

export async function writeSubmission(
  db: D1Database, ownerId: string, source: "telegram" | "dashboard", sourceKey: string,
  events: LogEvent[], now: number, requiresConsent = false, requestAt: number | null = null,
  selected?: SelectedActivity,
): Promise<SavedSubmission | null> {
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
      AND (j.uses_voice = 0 OR o.ai_voice = 1)
  `;
  const writes = [
    db.prepare(`
      INSERT INTO submissions (id, owner_id, source, source_key, state, interpretation, created_at)
      SELECT ?, ?, ?, ?, 'accepted', ?, ?
      WHERE ${AFTER_DELETION} AND (? = 0 OR EXISTS (${eligibleJob})) AND NOT EXISTS (
        SELECT 1 FROM json_each(?) AS event
        LEFT JOIN habits h ON h.id = json_extract(event.value, '$.habitId') AND h.owner_id = ?
        WHERE h.id IS NULL OR h.active_from > json_extract(event.value, '$.date')
          OR h.archived_on <= json_extract(event.value, '$.date') OR (? IS NOT NULL AND h.unit <> ?)
      )
      ON CONFLICT (owner_id, source, source_key) DO NOTHING
      RETURNING (SELECT week_starts_on FROM owners WHERE id = ?) AS week_starts_on
    `).bind(id, ownerId, source, sourceKey, interpretation, now, requestAt, Number(requiresConsent), ownerId,
      sourceKey, now, interpretation, ownerId, selected?.unit ?? null, selected?.unit ?? null, ownerId),
    ...logInserts(db, ownerId, id, events),
    db.prepare("UPDATE submissions SET state = 'complete' WHERE owner_id = ? AND id = ?").bind(ownerId, id),
  ];
  if (selected?.activity) {
    const activity = activityEntry(selected.activity);
    writes.push(db.prepare(`
      UPDATE habits SET activities = json_insert(activities, '$[#]', json(?))
      WHERE owner_id = ? AND id = ? AND archived_on IS NULL AND json_array_length(activities) < 8
        AND NOT EXISTS (SELECT 1 FROM json_each(activities) WHERE json_extract(value, '$.key') = ?)
        AND EXISTS (SELECT 1 FROM submissions WHERE owner_id = ? AND id = ? AND state = 'complete')
    `).bind(JSON.stringify(activity), ownerId, events[0].habitId, activity.key, ownerId, id));
  }
  if (requiresConsent) {
    writes.push(db.prepare(`
      UPDATE language_jobs SET state = 'finished', text = NULL, answer = NULL, voice_file_id = NULL, interpretation = NULL, choice = NULL
      WHERE owner_id = ? AND update_id = ? AND EXISTS (${eligibleJob})
        AND EXISTS (SELECT 1 FROM submissions
          WHERE owner_id = ? AND source = 'telegram' AND source_key = ? AND state = 'complete')
    `).bind(ownerId, sourceKey, ownerId, sourceKey, now, ownerId, sourceKey));
  }

  const dates = [...new Set(events.map((event) => event.date))].sort();
  // Cover the whole week on either side of each credited date for the owner's transaction-time week start.
  const days = [...new Set(dates.flatMap((date) => Array.from({ length: 13 }, (_, offset) => addDays(date, offset - 6))))];
  // Finish AI receipts and read the progress snapshot in the same transaction as the new logs.
  const results = await db.batch([
    ...writes,
    habitQuery(db, ownerId),
    goalQuery(db, ownerId),
    db.prepare(`
      SELECT habit_id, credited_on, sum(quantity_milli) AS quantity_milli
      FROM habit_logs WHERE owner_id = ? AND credited_on IN (SELECT value FROM json_each(?))
        AND submission_id <> ? AND EXISTS (SELECT 1 FROM submissions WHERE owner_id = ? AND id = ?)
      GROUP BY habit_id, credited_on
    `).bind(ownerId, JSON.stringify(days), id, ownerId, id),
  ]);
  const inserted = results[0].meta.changes === 1;
  // A job saved before this change may still be waiting for its confirmation.
  const confirmedLegacy = requiresConsent && results[writes.length - 1].meta.changes === 1;
  if (inserted || confirmedLegacy) {
    const [habitRows, goals, logs] = results.slice(writes.length);
    const habits = (habitRows.results as HabitRow[]).map(habitFromRow);
    const habit = events.length === 1 ? habits.find(({ id }) => id === events[0].habitId) : undefined;
    if (!inserted) return { milestones: [], habit };
    const { week_starts_on } = results[0].results[0] as Pick<Owner, "week_starts_on">;
    const previous: ProgressData = {
      habits, goals: goals.results as Goal[], logs: logs.results as ProgressData["logs"],
    };
    const added = events.map(({ habitId, date, quantityMilli }) => ({
      habit_id: habitId, credited_on: date, quantity_milli: quantityMilli,
    }));
    const milestones = checkInMilestones(previous, added, dates, week_starts_on, localDate(now, events[0].timezone));
    return { milestones, habit };
  }
  const existing = await db.prepare(
    "SELECT 1 FROM submissions WHERE owner_id = ? AND source = ? AND source_key = ?",
  ).bind(ownerId, source, sourceKey).first();
  if (existing || (requestAt !== null && !await isAfterDeletion(db, requestAt))) return null;
  if (requiresConsent && !await db.prepare(eligibleJob).bind(ownerId, sourceKey, now).first()) {
    throw new InputError("AI logging is no longer authorized for this entry.");
  }
  throw new InputError("A habit is no longer available for the chosen date.");
}

export async function correctLog(
  db: D1Database, ownerId: string, id: string, quantity: unknown, date: unknown, today: string,
  issuedAt: number | null = null,
) {
  const dateError = "Choose a date when the habit was active, up to today.";
  if (!isLocalDate(date)) throw new InputError(dateError);
  const result = await db.prepare(`
    UPDATE habit_logs
    SET quantity_milli = ?, occurred_at = CASE WHEN credited_on = ? THEN occurred_at ELSE NULL END,
      credited_on = ?
    WHERE owner_id = ? AND id = ? AND ${AFTER_DELETION}
      AND (credited_on = ? OR (? <= ? AND EXISTS (
        SELECT 1 FROM habits h WHERE h.owner_id = habit_logs.owner_id AND h.id = habit_logs.habit_id
          AND h.active_from <= ? AND (h.archived_on IS NULL OR h.archived_on > ?)
      )))
  `).bind(quantityMilli(quantity), date, date, ownerId, id, issuedAt, date, date, today, date, date).run();
  if (result.meta.changes === 0) {
    await requireCurrentSession(db, issuedAt);
    const log = await db.prepare("SELECT 1 FROM habit_logs WHERE owner_id = ? AND id = ?").bind(ownerId, id).first();
    throw new InputError(log ? dateError : "This entry is unavailable.");
  }
}

export async function removeLog(db: D1Database, ownerId: string, id: string, issuedAt: number | null = null) {
  const result = await db.prepare(`DELETE FROM habit_logs WHERE owner_id = ? AND id = ? AND ${AFTER_DELETION}`)
    .bind(ownerId, id, issuedAt).run();
  if (result.meta.changes === 0) await requireCurrentSession(db, issuedAt);
}
