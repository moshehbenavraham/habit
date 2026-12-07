import { isTimezone } from "../domain/calendar.ts";
import type { Owner } from "../domain/habits.ts";
import { nextOccurrence } from "../domain/scheduling.ts";
import type { Schedule } from "../domain/scheduling.ts";
import { InputError, readOwner } from "./data.ts";

// A minute tick handles one occurrence, so a full batch fits inside the 15-minute catch-up window.
const MAX_SCHEDULES = 12;
const SNOOZE_MS = 15 * 60_000;

export function readSchedules(db: D1Database, ownerId: string) {
  return db.prepare(`
    SELECT s.id, s.habit_id, s.kind, s.minute, s.weekdays, s.timezone, s.enabled, s.revision,
      s.next_due_at, s.next_due_on, min(s.ready_at, coalesce(d.ready_at, s.ready_at)) AS ready_at,
      CASE WHEN s.snoozed_until >= s.next_due_at OR d.ready_at IS NOT NULL THEN s.snoozed_until END AS snoozed_until
    FROM schedules s LEFT JOIN reminder_deliveries d ON d.owner_id = s.owner_id AND d.schedule_id = s.id
      AND d.schedule_revision = s.revision AND s.snoozed_until = d.ready_at AND d.state IN ('claimed', 'retry')
    WHERE s.owner_id = ? AND s.canceled = 0 ORDER BY s.enabled DESC, ready_at
  `).bind(ownerId).all<Schedule>().then(({ results }) => results);
}

const STALE = "This schedule changed. Refresh the dashboard and try again.";

export async function saveSchedule(
  db: D1Database, owner: Owner, now: number, input: Record<string, unknown>, id?: string,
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
  const canSave = `
    EXISTS (SELECT 1 FROM owners WHERE id = ? AND timezone = ? AND week_starts_on = ?)
      AND (? IS NULL OR EXISTS (SELECT 1 FROM habits WHERE owner_id = ? AND id = ? AND archived_on IS NULL))
  `;
  const guard = [owner.id, timezone, owner.week_starts_on, target, owner.id, target];
  const mutation = id ? db.prepare(`
    UPDATE schedules SET kind = ?, habit_id = ?, minute = ?, weekdays = ?, timezone = ?, revision = revision + 1,
      snoozed_until = NULL, next_due_at = ?, next_due_on = ?
    WHERE owner_id = ? AND id = ? AND revision = ? AND canceled = 0 AND ${canSave}
  `).bind(kind, target, minute, weekdays, timezone, next.at, next.date, owner.id, scheduleId, revision, ...guard)
    : db.prepare(`
      INSERT INTO schedules (id, owner_id, habit_id, kind, minute, weekdays, timezone, next_due_at, next_due_on)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${canSave}
        AND (SELECT count(*) FROM schedules WHERE owner_id = ? AND canceled = 0) < ?
    `).bind(scheduleId, owner.id, target, kind, minute, weekdays, timezone, next.at, next.date,
      ...guard, owner.id, MAX_SCHEDULES);
  const [saved] = await db.batch([
    mutation,
    db.prepare("UPDATE owners SET schedule_revision = schedule_revision + 1 WHERE id = ? AND changes() = 1").bind(owner.id),
  ]);
  if (saved.meta.changes !== 1) throw new InputError(id ? STALE : "The habit is unavailable, preferences changed, or the schedule limit was reached.");
  return scheduleId;
}

export async function controlSchedule(
  db: D1Database, owner: Owner, id: string, action: unknown, revision: unknown, now: number,
) {
  const schedule = await db.prepare(`
    SELECT * FROM schedules WHERE owner_id = ? AND id = ? AND canceled = 0
  `).bind(owner.id, id).first<Schedule>();
  if (!schedule || schedule.revision !== revision || schedule.timezone !== owner.timezone) throw new InputError(STALE);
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
  const pendingKey = pending?.occurrence_key ?? null;
  const [result] = await db.batch([
    db.prepare(`
      UPDATE schedules SET enabled = ?, canceled = ?, snoozed_until = ?, next_due_at = ?, next_due_on = ?,
        revision = revision + 1
      WHERE owner_id = ? AND id = ? AND revision = ? AND canceled = 0
        AND (? IS NULL OR EXISTS (
          SELECT 1 FROM reminder_deliveries WHERE owner_id = ? AND schedule_id = ?
            AND occurrence_key = ? AND schedule_revision = ? AND state IN ('claimed', 'retry') AND ready_at = ?
        ))
    `).bind(Number(action === "resume" || action === "snooze"), Number(action === "cancel"), snoozed,
      next.at, next.date, owner.id, id, revision, pendingKey, owner.id, id, pendingKey, revision, pending?.ready_at ?? null),
    db.prepare("UPDATE owners SET schedule_revision = schedule_revision + 1 WHERE id = ? AND changes() = 1").bind(owner.id),
    ...(pending && snoozed !== null ? [db.prepare(`
      UPDATE reminder_deliveries SET schedule_revision = schedule_revision + 1, ready_at = ?, deadline = ?
      WHERE owner_id = ? AND schedule_id = ? AND occurrence_key = ? AND schedule_revision = ? AND changes() = 1
    `).bind(snoozed, snoozed + (schedule.kind === "habit" ? SNOOZE_MS : 4 * SNOOZE_MS),
      owner.id, id, pendingKey, revision)] : []),
  ]);
  if (result.meta.changes !== 1) throw new InputError(STALE);
}

export async function saveClockPreferences(
  db: D1Database, ownerId: string, timezone: unknown, startsOn: unknown, now: number,
) {
  if (!isTimezone(timezone)) throw new InputError("Enter an IANA timezone such as Asia/Jerusalem.");
  if (startsOn !== 0 && startsOn !== 1) throw new InputError("Choose Sunday or Monday.");
  const owner = await readOwner(db, ownerId);
  if (!owner) throw new InputError("Start the bot to set preferences.");
  if (owner.timezone === timezone && owner.week_starts_on === startsOn) return;

  const schedules = await readSchedules(db, ownerId);
  const upcoming = schedules.map((schedule) => {
    const next = nextOccurrence({ ...schedule, timezone }, now);
    return { id: schedule.id, at: next.at, date: next.date };
  });
  const [changed] = await db.batch([
    db.prepare(`
      UPDATE owners SET timezone = ?, week_starts_on = ?, schedule_revision = schedule_revision + 1
      WHERE id = ? AND schedule_revision = ?
    `).bind(timezone, startsOn, ownerId, owner.schedule_revision),
    db.prepare(`
      UPDATE schedules AS s SET timezone = ?, next_due_at = json_extract(event.value, '$.at'),
        next_due_on = json_extract(event.value, '$.date'), revision = revision + 1
      FROM json_each(?) AS event WHERE s.owner_id = ? AND s.id = json_extract(event.value, '$.id')
        AND changes() = 1
    `).bind(timezone, JSON.stringify(upcoming), ownerId),
  ]);
  if (changed.meta.changes !== 1) throw new InputError(STALE);
}
