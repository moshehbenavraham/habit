import { addDays, weekday, weekStart } from "../domain/calendar.ts";
import type { Owner } from "../domain/habits.ts";
import { goalOn, weekReport } from "../domain/habits.ts";
import { coachingFor } from "./coaching.ts";
import { nextOccurrence } from "../domain/scheduling.ts";
import type { Schedule } from "../domain/scheduling.ts";
import { sendTelegramReminder } from "./bot-api.ts";
import type { DeliveryResult } from "./bot-api.ts";
import { trackerData } from "./data.ts";
import type { Env } from "./index.ts";
import { MAX_SCHEDULES } from "./schedules.ts";

const MINUTE = 60_000;
const HABIT_WINDOW = 15 * MINUTE;
const RECAP_WINDOW = 60 * MINUTE;
const MAX_DUE_PER_TICK = 1;

type DueSchedule = Omit<Schedule, "notes">;

interface Attempt {
  schedule_id: string;
  occurrence_key: string;
  schedule_revision: number;
  due_on: string;
  deadline: number;
  ready_at: number;
  state: "claimed" | "retry" | "sending";
  kind: "weekly" | "habit" | null;
  habit_id: string | null;
  notes: string | null;
}

export async function claimReminders(
  db: D1Database, owner: Owner, now: number, ready?: DueSchedule | null, capacity = MAX_DUE_PER_TICK,
) {
  const schedules = ready === undefined ? (await db.prepare(`
    SELECT id, kind, habit_id, minute, weekdays, timezone, revision, enabled,
      next_due_at, next_due_on, ready_at, snoozed_until
    FROM schedules WHERE owner_id = ? AND enabled = 1 AND canceled = 0 AND ready_at <= ?
    ORDER BY ready_at LIMIT ?
  `).bind(owner.id, now, capacity).all<DueSchedule>()).results : ready ? [ready] : [];

  for (const schedule of schedules) {
    const { id, kind, next_due_at: dueAt, revision } = schedule;
    const window = kind === "habit" ? HABIT_WINDOW : RECAP_WINDOW;
    // nextOccurrence is exclusive, so include an occurrence exactly at the catch-up boundary.
    const recovered = now > schedule.ready_at + window
      ? nextOccurrence(schedule, Math.max(dueAt, now - window - 1)) : null;
    const catchUp = recovered && recovered.at <= now ? recovered : null;
    const dueOn = catchUp?.date ?? schedule.next_due_on;
    const next = recovered && recovered.at > now
      ? recovered : nextOccurrence(schedule, now, catchUp?.date ?? (now - dueAt <= window ? dueOn : undefined));
    const period = kind === "weekly" ? addDays(weekStart(dueOn, owner.week_starts_on), -7) : dueOn;
    const key = kind === "weekly" ? period : `${period}/${schedule.minute}`;
    const deadline = (catchUp?.at ?? schedule.ready_at) + window;
    await db.batch([
      db.prepare(`
        INSERT INTO reminder_deliveries (
          owner_id, schedule_id, occurrence_key, schedule_revision, due_on, deadline, ready_at, state
        )
        SELECT owner_id, id, ?, revision, ?, ?, ?, ? FROM schedules
        WHERE owner_id = ? AND id = ? AND revision = ? AND next_due_at = ? AND enabled = 1 AND canceled = 0
          AND ready_at <= ? AND EXISTS (SELECT 1 FROM owners
            WHERE id = ? AND delivery_enabled = 1 AND schedule_revision = ?)
        ON CONFLICT (owner_id, schedule_id, occurrence_key) DO UPDATE SET
          schedule_revision = excluded.schedule_revision, due_on = excluded.due_on,
          deadline = excluded.deadline, ready_at = excluded.ready_at, state = excluded.state
        WHERE reminder_deliveries.schedule_revision <> excluded.schedule_revision
          AND reminder_deliveries.attempt_at IS NULL
          AND reminder_deliveries.state IN ('claimed', 'suppressed', 'expired')
      `).bind(key, dueOn, deadline, now, now > deadline ? "expired" : "claimed", owner.id, id, revision, dueAt, now, owner.id, owner.schedule_revision),
      db.prepare(`
        UPDATE schedules SET next_due_at = ?, next_due_on = ?, snoozed_until = NULL
        WHERE owner_id = ? AND id = ? AND revision = ? AND next_due_at = ? AND enabled = 1 AND canceled = 0
          AND EXISTS (SELECT 1 FROM owners WHERE id = ? AND delivery_enabled = 1 AND schedule_revision = ?)
          AND EXISTS (SELECT 1 FROM reminder_deliveries WHERE owner_id = ? AND schedule_id = ? AND occurrence_key = ?)
      `).bind(next.at, next.date, owner.id, id, revision, dueAt, owner.id, owner.schedule_revision, owner.id, id, key),
    ]);
  }
}

const BEGIN_SEND = `
  UPDATE reminder_deliveries AS delivery SET state = 'sending', ready_at = ?, attempt_at = ?
  WHERE owner_id = ? AND schedule_id = ? AND occurrence_key = ? AND state = ?
    AND ready_at = ? AND ready_at <= ?
    AND EXISTS (
      SELECT 1 FROM schedules s JOIN owners o ON o.id = s.owner_id
      WHERE s.owner_id = delivery.owner_id AND s.id = delivery.schedule_id
        AND s.revision = delivery.schedule_revision AND s.revision = ? AND s.enabled = 1 AND s.canceled = 0
        AND (s.snoozed_until IS NULL OR s.snoozed_until <= ?)
        AND o.delivery_enabled = 1 AND o.chat_id = ?
    )
`;

function sendParameters(owner: Owner, attempt: Attempt, now: number) {
  return [now + MINUTE, now, owner.id, attempt.schedule_id, attempt.occurrence_key, attempt.state,
    attempt.ready_at, now, attempt.schedule_revision, now, owner.chat_id];
}

async function startHabitDelivery(db: D1Database, owner: Owner, attempt: Attempt, habitId: string, now: number) {
  const date = attempt.due_on;
  const goal = await db.prepare(`
    WITH effective AS (
      SELECT period, target_milli, weekdays FROM habit_goals
      WHERE owner_id = ? AND habit_id = ? AND effective_from <= ?
      ORDER BY effective_from DESC LIMIT 1
    ), due AS MATERIALIZED (
      SELECT h.name, h.unit, g.target_milli - coalesce((
        SELECT sum(quantity_milli) FROM habit_logs
        WHERE owner_id = h.owner_id AND habit_id = h.id
          AND credited_on BETWEEN
            CASE g.period WHEN 'week' THEN date(?, '-' || ((? + 7 - o.week_starts_on) % 7) || ' days')
              ELSE ? END AND ?
      ), 0) AS remaining
      FROM habits h JOIN owners o ON o.id = h.owner_id CROSS JOIN effective g
      WHERE h.owner_id = ? AND h.id = ? AND h.active_from <= ?
        AND (h.archived_on IS NULL OR h.archived_on > ?) AND (g.weekdays & ?) <> 0
    )
    ${BEGIN_SEND}
      AND EXISTS (SELECT 1 FROM due WHERE remaining > 0)
    RETURNING (SELECT name FROM due) AS name, (SELECT unit FROM due) AS unit,
      (SELECT remaining FROM due) AS remaining
  `).bind(owner.id, habitId, date, date, weekday(date), date, date, owner.id,
    habitId, date, date, 1 << weekday(date), ...sendParameters(owner, attempt, now))
    .first<{ name: string; unit: string; remaining: number }>();
  return goal
    ? `🔔 Reminder · ${goal.name}\n${goal.remaining / 1000} ${goal.unit} remaining. Open the Tracker or use /log.`
    : null;
}

async function recapReport(db: D1Database, owner: Owner, start: string) {
  const end = addDays(start, 6);
  const data = await trackerData(db, owner.id, start, end);
  const days = weekReport(data, start, addDays(end, 1), weekday(start));
  const complete = days.filter((day) => day.scheduled && day.completed === day.scheduled).length;
  const partial = days.filter((day) => day.completed + day.partial > 0 && day.completed < day.scheduled).length;
  const missed = days.filter((day) => day.scheduled && day.missed === day.scheduled).length;
  const totals = new Map<string, number>();
  for (const log of data.logs) totals.set(log.habit_id, (totals.get(log.habit_id) ?? 0) + log.quantity_milli);
  const lines = data.habits.filter((habit) => totals.has(habit.id)).map((habit) =>
    `${habit.name} · ${totals.get(habit.id)! / 1000} ${habit.unit}`);
  const text = [`Week of ${start}`, `${complete} complete days · ${partial} partial · ${missed} missed`, ...lines]
    .join("\n").slice(0, 3500).replace(/[\uD800-\uDBFF]$/, "");
  const goals = !owner.ai_coaching ? [] : data.habits.flatMap((habit) => {
    if (habit.active_from > end || (habit.archived_on && habit.archived_on <= start)) return [];
    const goal = goalOn(data.goals, habit.id, end);
    return goal ? [{
      habit: habit.name, unit: habit.unit, total: (totals.get(habit.id) ?? 0) / 1000,
      target: goal.target_milli / 1000, period: goal.period,
    }] : [];
  });
  return { text, goals };
}

function finishAttempt(
  db: D1Database, ownerId: string, attempt: Attempt, state: string, messageId: number | null = null, retryAt = 0,
) {
  // A rule-preserving edit can move an in-flight send to the new schedule revision.
  // Its state and ready_at still identify the same send, including when the receipt arrives late.
  return db.prepare(`
    UPDATE reminder_deliveries SET state = ?, telegram_message_id = ?, ready_at = ?
    WHERE owner_id = ? AND schedule_id = ? AND occurrence_key = ? AND state = ? AND ready_at = ?
      AND (schedule_revision = ? OR state = 'sending')
  `).bind(state, messageId, retryAt, ownerId, attempt.schedule_id, attempt.occurrence_key, attempt.state,
    attempt.ready_at, attempt.schedule_revision).run();
}

export async function sendAttempt(
  env: Env, owner: Owner, attempt: Attempt, now: number, deliver: typeof sendTelegramReminder, started = Date.now(),
) {
  const db = env.DB;
  if (attempt.state === "sending") {
    await finishAttempt(db, owner.id, attempt, "uncertain");
    return;
  }
  if (now > attempt.deadline) {
    await finishAttempt(db, owner.id, attempt, "expired");
    return;
  }
  if (attempt.kind === null || !owner.chat_id || !env.TELEGRAM_BOT_TOKEN) {
    await finishAttempt(db, owner.id, attempt, "suppressed");
    return;
  }

  let text: string | null = null;
  if (attempt.kind === "habit" && attempt.habit_id) {
    text = await startHabitDelivery(db, owner, attempt, attempt.habit_id, now);
  } else if (attempt.kind === "weekly") {
    const report = await recapReport(db, owner, attempt.occurrence_key);
    const coaching = owner.ai_coaching
      ? await coachingFor(db, env.AI, owner.id, attempt.occurrence_key, report.text, report.goals, now)
      : null;
    const permitted = await db.prepare(`
      ${BEGIN_SEND}
      RETURNING (SELECT ai_coaching FROM owners WHERE id = ?) AS ai_coaching
    `).bind(...sendParameters(owner, attempt, now), owner.id).first<{ ai_coaching: number }>();
    if (permitted) {
      text = `📊 Weekly summary\n${report.text}`;
      if (coaching && permitted.ai_coaching) text += `\n\n💡 Coaching\n${coaching}`;
    }
  }
  if (!text) {
    await finishAttempt(db, owner.id, attempt, "suppressed");
    return;
  }
  const claimed = { ...attempt, state: "sending" as const, ready_at: now + MINUTE };
  if (attempt.notes) text += `\n\n${attempt.notes}`;

  let receipt: DeliveryResult;
  try {
    receipt = await deliver(env.TELEGRAM_BOT_TOKEN, owner.chat_id, text);
  } catch {
    receipt = { status: "uncertain" };
  }
  console.log("reminder_" + receipt.status, attempt.kind);
  if (receipt.status === "sent") {
    await finishAttempt(db, owner.id, claimed, "sent", receipt.messageId);
  } else if (receipt.status === "limited") {
    const retryAt = now + Math.max(0, Date.now() - started) + receipt.retryAfter * 1000;
    await finishAttempt(db, owner.id, claimed, retryAt <= attempt.deadline ? "retry" : "expired", null, retryAt);
  } else {
    await finishAttempt(db, owner.id, claimed, receipt.status);
    if (receipt.status === "blocked") {
      await db.prepare("UPDATE owners SET delivery_enabled = 0 WHERE id = ? AND chat_id = ?")
        .bind(owner.id, owner.chat_id).run();
    }
  }
}

export async function deliverReminders(
  env: Env, owner: Owner, now: number, deliver = sendTelegramReminder, capacity = MAX_DUE_PER_TICK, started = Date.now(),
) {
  const { results } = await env.DB.prepare(`
    SELECT d.schedule_id, d.occurrence_key, d.schedule_revision, d.due_on, d.deadline, d.ready_at, d.state,
      s.kind, s.habit_id, s.notes
    FROM reminder_deliveries d
    LEFT JOIN schedules s ON s.owner_id = d.owner_id AND s.id = d.schedule_id
      AND s.revision = d.schedule_revision AND s.enabled = 1 AND s.canceled = 0
    WHERE d.owner_id = ? AND d.state IN ('claimed', 'retry', 'sending') AND d.ready_at <= ?
    ORDER BY d.ready_at LIMIT ?
  `).bind(owner.id, now, capacity).all<Attempt>();
  for (const attempt of results) await sendAttempt(env, owner, attempt, now, deliver, started);
}

export async function runReminders(env: Env, now: number, deliver = sendTelegramReminder) {
  const started = Date.now();
  if (!env.TELEGRAM_OWNER_ID || env.REMINDER_DELIVERY_PAUSED === "true") return false;
  const owner = await env.DB.prepare(`
    SELECT o.*, CASE WHEN s.id IS NOT NULL THEN json_object(
      'id', s.id, 'kind', s.kind, 'habit_id', s.habit_id, 'minute', s.minute, 'weekdays', s.weekdays,
      'timezone', s.timezone, 'revision', s.revision, 'enabled', s.enabled, 'next_due_at', s.next_due_at,
      'next_due_on', s.next_due_on, 'ready_at', s.ready_at, 'snoozed_until', s.snoozed_until
    ) END AS due_schedule, EXISTS (
      SELECT 1 FROM schedules WHERE owner_id = o.id AND enabled = 1 AND canceled = 0 LIMIT 1 OFFSET ?
    ) AS legacy_capacity
    FROM owners o
    LEFT JOIN schedules s ON s.owner_id = o.id AND s.id = (
      SELECT id FROM schedules WHERE owner_id = o.id AND enabled = 1 AND canceled = 0 AND ready_at <= ?
      ORDER BY ready_at LIMIT 1
    )
    WHERE o.id = ? AND o.timezone IS NOT NULL AND o.chat_id IS NOT NULL AND o.delivery_enabled = 1
      AND (s.id IS NOT NULL OR EXISTS (
        SELECT 1 FROM reminder_deliveries WHERE owner_id = o.id
          AND state IN ('claimed', 'retry', 'sending') AND ready_at <= ?
      ))
  `).bind(MAX_SCHEDULES, now, env.TELEGRAM_OWNER_ID, now)
    .first<Owner & { due_schedule: string | null; legacy_capacity: 0 | 1 }>();
  if (!owner) return false;
  const capacity = owner.legacy_capacity ? 2 : MAX_DUE_PER_TICK;
  const ready = !owner.due_schedule ? null : owner.legacy_capacity ? undefined : JSON.parse(owner.due_schedule) as DueSchedule;
  await claimReminders(env.DB, owner, now, ready, capacity);
  await deliverReminders(env, owner, now, deliver, capacity, started);
  return true;
}
