import { isTimezone } from "../domain/calendar.ts";
import type { Owner } from "../domain/habits.ts";
import { MAX_REMINDER_NOTES_LENGTH, nextOccurrence } from "../domain/scheduling.ts";
import type { Schedule } from "../domain/scheduling.ts";
import { AFTER_DELETION, InputError, isAfterDeletion, readOwner, requireCurrentSession } from "./data.ts";

// Keep new configurations within the normal one-per-minute delivery budget.
export const MAX_SCHEDULES = 12;
const SNOOZE_MS = 15 * 60_000;

export function visibleSchedulesQuery(db: D1Database, ownerId: string) {
  return db.prepare(`
    WITH visible AS (
      SELECT s.*, EXISTS (
        SELECT 1 FROM reminder_deliveries d WHERE d.owner_id = s.owner_id AND d.schedule_id = s.id
          AND d.schedule_revision = s.revision AND d.ready_at = s.snoozed_until AND d.state IN ('claimed', 'retry')
      ) AS pending_snooze
      FROM schedules s WHERE s.owner_id = ? AND s.canceled = 0
    )
    SELECT id, habit_id, kind, notes, minute, weekdays, timezone, enabled, revision, next_due_at, next_due_on,
      CASE WHEN pending_snooze THEN snoozed_until ELSE ready_at END AS ready_at,
      CASE WHEN pending_snooze OR snoozed_until >= next_due_at THEN snoozed_until END AS snoozed_until
    FROM visible ORDER BY enabled DESC, ready_at
  `).bind(ownerId);
}

export async function readSchedules(db: D1Database, ownerId: string) {
  return (await visibleSchedulesQuery(db, ownerId).all<Schedule>()).results;
}

const STALE = "This schedule changed. Refresh the dashboard and try again.";

function scheduleNotes(value: unknown) {
  if (value === undefined) return null;
  if (typeof value !== "string" || !value.isWellFormed() || value.includes("\0")) {
    throw new InputError("Enter valid text for the reminder notes.");
  }
  if ([...value].length > MAX_REMINDER_NOTES_LENGTH) {
    throw new InputError("Reminder notes can contain up to 16,384 characters.");
  }
  return value.trim() ? value.replace(/\r\n?/g, "\n") : "";
}

export async function saveSchedule(
  db: D1Database, owner: Owner, now: number, input: Record<string, unknown>, id?: string,
  issuedAt: number | null = null,
) {
  const { kind, habitId, minute, weekdays, revision } = input;
  const timezone = owner.timezone;
  if (!timezone) throw new InputError("Set your timezone first.");
  if (kind !== "habit" && kind !== "weekly") throw new InputError("Choose a habit reminder or weekly recap.");
  if (typeof minute !== "number" || !Number.isInteger(minute) || minute < 0 || minute > 1439 ||
    typeof weekdays !== "number" || !Number.isInteger(weekdays) || weekdays < 1 || weekdays > 127 ||
    (kind === "weekly" && (weekdays & (weekdays - 1)) !== 0)) {
    throw new InputError("Choose a time and the days to send. A weekly recap uses one day.");
  }
  if (kind === "habit" && typeof habitId !== "string") throw new InputError("Choose an active habit.");
  if (id && (typeof revision !== "number" || !Number.isInteger(revision))) throw new InputError(STALE);

  const next = nextOccurrence({ timezone, minute, weekdays }, now);
  const scheduleId = id ?? crypto.randomUUID();
  const target = kind === "habit" ? habitId : null;
  const notes = scheduleNotes(input.notes);
  const currentRule = id ? await db.prepare(
    "SELECT kind, habit_id, minute, weekdays, timezone FROM schedules WHERE owner_id = ? AND id = ? AND revision = ?",
  ).bind(owner.id, id, revision).first<Pick<Schedule, "kind" | "habit_id" | "minute" | "weekdays" | "timezone">>() : null;
  const sameRule = Number(currentRule?.kind === kind && currentRule.habit_id === target &&
    currentRule.minute === minute && currentRule.weekdays === weekdays && currentRule.timezone === timezone);
  const canSave = `
    EXISTS (SELECT 1 FROM owners WHERE id = ? AND timezone = ? AND week_starts_on = ?)
      AND (? IS NULL OR EXISTS (SELECT 1 FROM habits WHERE owner_id = ? AND id = ? AND archived_on IS NULL))
      AND ${AFTER_DELETION}
  `;
  const guard = [owner.id, timezone, owner.week_starts_on, target, owner.id, target, issuedAt];
  const mutation = id ? db.prepare(`
    UPDATE schedules SET kind = ?, habit_id = ?, minute = ?, weekdays = ?, timezone = ?, revision = revision + 1,
      snoozed_until = CASE WHEN ? THEN snoozed_until END,
      next_due_at = CASE WHEN ? THEN next_due_at ELSE ? END,
      next_due_on = CASE WHEN ? THEN next_due_on ELSE ? END, notes = coalesce(?, notes)
    WHERE owner_id = ? AND id = ? AND revision = ? AND canceled = 0 AND ${canSave}
  `).bind(kind, target, minute, weekdays, timezone, sameRule, sameRule, next.at, sameRule, next.date, notes,
      owner.id, scheduleId, revision, ...guard)
    : db.prepare(`
      INSERT INTO schedules (id, owner_id, habit_id, kind, minute, weekdays, timezone, next_due_at, next_due_on, notes)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${canSave}
        AND (SELECT count(*) FROM schedules WHERE owner_id = ? AND canceled = 0) < ?
    `).bind(scheduleId, owner.id, target, kind, minute, weekdays, timezone, next.at, next.date, notes ?? "",
      ...guard, owner.id, MAX_SCHEDULES);
  const [saved] = await db.batch([
    mutation,
    db.prepare("UPDATE owners SET schedule_revision = schedule_revision + 1 WHERE id = ? AND changes() = 1").bind(owner.id),
    ...(sameRule ? [db.prepare(`
      UPDATE reminder_deliveries SET schedule_revision = schedule_revision + 1
      WHERE owner_id = ? AND schedule_id = ? AND schedule_revision = ?
        AND state IN ('claimed', 'retry', 'sending') AND changes() = 1
    `).bind(owner.id, scheduleId, revision)] : []),
  ]);
  if (saved.meta.changes !== 1) {
    await requireCurrentSession(db, issuedAt);
    throw new InputError(id ? STALE : "The habit is unavailable, preferences changed, or the schedule limit was reached.");
  }
  return scheduleId;
}

export async function controlSchedule(
  db: D1Database, owner: Owner, id: string, action: unknown, revision: unknown, now: number,
  issuedAt: number | null = null,
) {
  const schedule = await db.prepare(`
    SELECT * FROM schedules WHERE owner_id = ? AND id = ? AND canceled = 0
  `).bind(owner.id, id).first<Schedule>();
  if (!schedule || schedule.revision !== revision || schedule.timezone !== owner.timezone) {
    await requireCurrentSession(db, issuedAt);
    throw new InputError(STALE);
  }
  if (action !== "snooze" && action !== "pause" && action !== "resume" && action !== "cancel") {
    throw new InputError("Choose a reminder action.");
  }
  if (action === "snooze" && !schedule.enabled) throw new InputError("Resume the reminder before snoozing.");
  const next = action === "resume"
    ? nextOccurrence(schedule, now)
    : { at: schedule.next_due_at, date: schedule.next_due_on };
  const pending = action === "snooze" ? await db.prepare(`
    SELECT occurrence_key, ready_at FROM reminder_deliveries
    WHERE owner_id = ? AND schedule_id = ? AND schedule_revision = ? AND state IN ('claimed', 'retry') AND deadline >= ?
    ORDER BY ready_at LIMIT 1
  `).bind(owner.id, id, revision, now).first<{ occurrence_key: string; ready_at: number }>() : null;
  const snoozed = action === "snooze" ? Math.max(pending?.ready_at ?? schedule.ready_at, now) + SNOOZE_MS : null;
  const [result] = await db.batch([
    db.prepare(`
      UPDATE schedules SET enabled = ?, canceled = ?, snoozed_until = ?,
        next_due_at = CASE WHEN ? THEN ? ELSE next_due_at END,
        next_due_on = CASE WHEN ? THEN ? ELSE next_due_on END,
        revision = revision + 1
      WHERE owner_id = ? AND id = ? AND revision = ? AND canceled = 0 AND ${AFTER_DELETION}
        AND (? = 0 OR (next_due_at = ? AND NOT EXISTS (
          SELECT 1 FROM reminder_deliveries WHERE owner_id = schedules.owner_id AND schedule_id = schedules.id
            AND schedule_revision = schedules.revision AND state = 'sending'
        )))
        AND (? IS NULL OR EXISTS (
          SELECT 1 FROM reminder_deliveries WHERE owner_id = ? AND schedule_id = ? AND occurrence_key = ?
            AND schedule_revision = ? AND state IN ('claimed', 'retry') AND ready_at = ?
        ))
    `).bind(Number(action === "resume" || action === "snooze"), Number(action === "cancel"), snoozed,
      Number(action === "resume"), next.at, Number(action === "resume"), next.date, owner.id, id, revision, issuedAt,
      Number(action === "snooze"), schedule.next_due_at, pending?.occurrence_key ?? null, owner.id, id,
      pending?.occurrence_key ?? null, revision, pending?.ready_at ?? null),
    db.prepare("UPDATE owners SET schedule_revision = schedule_revision + 1 WHERE id = ? AND changes() = 1").bind(owner.id),
    ...(pending && snoozed !== null ? [db.prepare(`
      UPDATE reminder_deliveries SET schedule_revision = schedule_revision + 1, ready_at = ?, deadline = ?
      WHERE owner_id = ? AND schedule_id = ? AND occurrence_key = ? AND schedule_revision = ? AND changes() = 1
    `).bind(snoozed, snoozed + (schedule.kind === "habit" ? SNOOZE_MS : 4 * SNOOZE_MS),
      owner.id, id, pending.occurrence_key, revision)] : []),
  ]);
  if (result.meta.changes !== 1) {
    await requireCurrentSession(db, issuedAt);
    throw new InputError(STALE);
  }
}

export async function saveClockPreferences(
  db: D1Database, ownerId: string, timezone: unknown, startsOn: unknown, now: number,
  telegramUpdate?: { id: number; sentAt: number }, issuedAt: number | null = null,
) {
  if (!isTimezone(timezone)) throw new InputError("Enter an IANA timezone such as Asia/Jerusalem.");
  if (telegramUpdate === undefined && startsOn !== 0 && startsOn !== 1) {
    throw new InputError("Choose Sunday or Monday.");
  }
  const owner = await readOwner(db, ownerId);
  if (!owner) throw new InputError("Start the bot to set preferences.");
  const weekStart = telegramUpdate === undefined ? startsOn : owner.week_starts_on;
  const timezoneChanged = owner.timezone !== timezone;
  const changed = timezoneChanged || owner.week_starts_on !== weekStart;
  if (!changed && telegramUpdate === undefined) {
    await requireCurrentSession(db, issuedAt);
    return true;
  }

  const sourceKey = telegramUpdate ? `timezone:${telegramUpdate.id}` : null;
  const receiptId = sourceKey ? crypto.randomUUID() : null;
  // Week start changes the report period at claim time, while the wall-clock recurrence stays the same.
  const schedules = timezoneChanged ? await readSchedules(db, ownerId) : [];
  const upcoming = schedules.map((schedule) => {
    const next = nextOccurrence({ ...schedule, timezone }, now);
    return { id: schedule.id, at: next.at, date: next.date };
  });
  const statements = [
    db.prepare(`
      UPDATE owners SET timezone = ?, week_starts_on = ?, schedule_revision = schedule_revision + 1
      WHERE id = ? AND schedule_revision = ? AND (timezone IS NOT ? OR week_starts_on <> ?) AND ${AFTER_DELETION}
        AND (? IS NULL OR EXISTS (SELECT 1 FROM submissions WHERE owner_id = owners.id AND id = ?))
    `).bind(timezone, weekStart, ownerId, owner.schedule_revision, timezone, weekStart, issuedAt, receiptId, receiptId),
    db.prepare(`
      UPDATE schedules AS s SET timezone = ?, next_due_at = json_extract(event.value, '$.at'),
        next_due_on = json_extract(event.value, '$.date'), revision = revision + 1,
        snoozed_until = CASE WHEN s.timezone <> ? THEN NULL ELSE s.snoozed_until END
      FROM json_each(?) AS event WHERE s.owner_id = ? AND s.id = json_extract(event.value, '$.id')
        AND changes() = 1
    `).bind(timezone, timezone, JSON.stringify(upcoming), ownerId),
  ];
  if (telegramUpdate) {
    statements.unshift(db.prepare(`
      INSERT INTO submissions (id, owner_id, source, source_key, state, interpretation, created_at)
      SELECT ?, id, 'telegram', ?, 'complete', '[]', ? FROM owners WHERE id = ? AND schedule_revision = ? AND ${AFTER_DELETION}
      ON CONFLICT (owner_id, source, source_key) DO NOTHING
    `).bind(receiptId, sourceKey, now, ownerId, owner.schedule_revision, telegramUpdate.sentAt));
  }
  const [result] = await db.batch(statements);
  if (result.meta.changes === 1) return true;
  await requireCurrentSession(db, issuedAt);
  if (telegramUpdate && !await isAfterDeletion(db, telegramUpdate.sentAt)) return false;
  if (sourceKey && await db.prepare(`
    SELECT 1 FROM submissions WHERE owner_id = ? AND source = 'telegram' AND source_key = ?
  `).bind(ownerId, sourceKey).first()) return false;
  throw new InputError(STALE);
}
