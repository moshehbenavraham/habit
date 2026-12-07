import { addDays, weekday, weekStart } from "../domain/calendar.ts";
import type { Owner } from "../domain/habits.ts";
import { goalOn, weekReport } from "../domain/habits.ts";
import { coachingFor } from "./coaching.ts";
import { nextOccurrence } from "../domain/scheduling.ts";
import type { Schedule } from "../domain/scheduling.ts";
import { sendTelegram } from "./bot-api.ts";
import type { DeliveryResult } from "./bot-api.ts";
import { readOwner, trackerData } from "./data.ts";
import type { Env } from "./index.ts";

const MINUTE = 60_000;
const HABIT_WINDOW = 15 * MINUTE;
const RECAP_WINDOW = 60 * MINUTE;
const MAX_DUE_PER_TICK = 2;

interface Attempt {
  schedule_id: string;
  occurrence_key: string;
  schedule_revision: number;
  due_on: string;
  deadline: number;
  ready_at: number;
  state: "claimed" | "retry" | "sending";
}

export async function claimReminders(db: D1Database, owner: Owner, now: number) {
  const { results } = await db.prepare(`
    SELECT id, kind, habit_id, minute, weekdays, timezone, revision, enabled,
      next_due_at, next_due_on, ready_at, snoozed_until
    FROM schedules WHERE owner_id = ? AND enabled = 1 AND canceled = 0 AND ready_at <= ?
    ORDER BY ready_at LIMIT ?
  `).bind(owner.id, now, MAX_DUE_PER_TICK).all<Schedule>();

  await Promise.all(results.map(async (schedule) => {
    const { id, kind, next_due_at: dueAt, revision } = schedule;
    const window = kind === "habit" ? HABIT_WINDOW : RECAP_WINDOW;
    const recovered = now > schedule.ready_at + window
      ? nextOccurrence(schedule, Math.max(dueAt, now - window - 1)) : null;
    const catchUp = recovered && recovered.at <= now ? recovered : null;
    const dueOn = catchUp?.date ?? schedule.next_due_on;
    const next = recovered && recovered.at > now ? recovered : nextOccurrence(schedule, now);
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
  }));
}

async function habitMessage(db: D1Database, owner: Owner, attempt: Attempt, habitId: string) {
  const date = attempt.due_on;
  const goal = await db.prepare(`
    WITH effective AS (
      SELECT period, target_milli, weekdays FROM habit_goals
      WHERE owner_id = ? AND habit_id = ? AND effective_from <= ?
      ORDER BY effective_from DESC LIMIT 1
    )
    SELECT h.name, h.unit, g.target_milli AS target, coalesce((
      SELECT sum(quantity_milli) FROM habit_logs
      WHERE owner_id = h.owner_id AND habit_id = h.id
        AND credited_on BETWEEN CASE g.period WHEN 'week' THEN ? ELSE ? END AND ?
    ), 0) AS total
    FROM habits h CROSS JOIN effective g
    WHERE h.owner_id = ? AND h.id = ? AND h.active_from <= ?
      AND (h.archived_on IS NULL OR h.archived_on > ?) AND (g.weekdays & ?) <> 0
  `).bind(owner.id, habitId, date, weekStart(date, owner.week_starts_on), date, date, owner.id,
    habitId, date, date, 1 << weekday(date)).first<{ name: string; unit: string; target: number; total: number }>();
  if (!goal || goal.total >= goal.target) return null;
  return `Reminder · ${goal.name}\n${(goal.target - goal.total) / 1000} ${goal.unit} remaining. Open the Tracker or use /log.`;
}

async function recapReport(db: D1Database, owner: Owner, start: string) {
  const end = addDays(start, 6);
  const data = await trackerData(db, owner.id, start, end);
  const days = weekReport(data, start, addDays(end, 1), owner.week_starts_on);
  const complete = days.filter((day) => day.scheduled && day.completed === day.scheduled).length;
  const partial = days.filter((day) => day.completed + day.partial > 0 && day.completed < day.scheduled).length;
  const missed = days.filter((day) => day.scheduled && day.missed === day.scheduled).length;
  const totals = new Map<string, number>();
  for (const log of data.logs) totals.set(log.habit_id, (totals.get(log.habit_id) ?? 0) + log.quantity_milli);
  const lines = data.habits.filter((habit) => totals.has(habit.id)).map((habit) =>
    `${habit.name} · ${totals.get(habit.id)! / 1000} ${habit.unit}`);
  const text = [`Week of ${start}`, `${complete} complete days · ${partial} partial · ${missed} missed`, ...lines]
    .join("\n").slice(0, 3500);
  const goals = data.habits.flatMap((habit) => {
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
  return db.prepare(`
    UPDATE reminder_deliveries SET state = ?, telegram_message_id = ?, ready_at = ?
    WHERE owner_id = ? AND schedule_id = ? AND occurrence_key = ? AND state = ? AND schedule_revision = ?
      AND ready_at = ?
  `).bind(state, messageId, retryAt, ownerId, attempt.schedule_id, attempt.occurrence_key, attempt.state,
    attempt.schedule_revision, attempt.ready_at).run();
}

async function sendAttempt(
  env: Env, owner: Owner, attempt: Attempt, now: number, deliver: typeof sendTelegram,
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
  const schedule = await db.prepare(`
    SELECT kind, habit_id FROM schedules WHERE owner_id = ? AND id = ? AND revision = ? AND enabled = 1 AND canceled = 0
  `).bind(owner.id, attempt.schedule_id, attempt.schedule_revision).first<Pick<Schedule, "kind" | "habit_id">>();
  if (!schedule || !owner.chat_id || !env.TELEGRAM_BOT_TOKEN) {
    await finishAttempt(db, owner.id, attempt, "suppressed");
    return;
  }
  const report = schedule.kind === "weekly" ? await recapReport(db, owner, attempt.occurrence_key) : null;
  const text = report?.text ?? await habitMessage(db, owner, attempt, schedule.habit_id!);
  if (!text) {
    await finishAttempt(db, owner.id, attempt, "suppressed");
    return;
  }

  const sending = await db.prepare(`
    UPDATE reminder_deliveries AS delivery
    SET state = 'sending', ready_at = ?, attempt_at = ?
    WHERE owner_id = ? AND schedule_id = ? AND occurrence_key = ? AND state = ? AND schedule_revision = ?
      AND ready_at = ? AND ready_at <= ?
      AND EXISTS (
        SELECT 1 FROM schedules s JOIN owners o ON o.id = s.owner_id
        WHERE s.owner_id = delivery.owner_id AND s.id = delivery.schedule_id
          AND s.revision = delivery.schedule_revision AND s.enabled = 1 AND s.canceled = 0
          AND (s.snoozed_until IS NULL OR s.snoozed_until <= ?)
          AND o.delivery_enabled = 1 AND o.chat_id = ?
      )
  `).bind(now + MINUTE, now, owner.id, attempt.schedule_id, attempt.occurrence_key, attempt.state,
    attempt.schedule_revision, attempt.ready_at, now, now, owner.chat_id).run();
  if (sending.meta.changes !== 1) return;
  const claimed = { ...attempt, state: "sending" as const, ready_at: now + MINUTE };

  const coaching = report && owner.ai_coaching
    ? await coachingFor(db, env.AI, owner.id, attempt.occurrence_key, report.text, report.goals, now)
    : null;
  const finalText = schedule.kind === "habit"
    ? await habitMessage(db, owner, attempt, schedule.habit_id!)
    : text;
  const permitted = await db.prepare(`
    SELECT o.ai_coaching FROM schedules s JOIN owners o ON o.id = s.owner_id
    WHERE s.owner_id = ? AND s.id = ? AND s.revision = ? AND s.enabled = 1 AND s.canceled = 0
      AND (s.snoozed_until IS NULL OR s.snoozed_until <= ?) AND o.delivery_enabled = 1 AND o.chat_id = ?
  `).bind(owner.id, attempt.schedule_id, attempt.schedule_revision, now, owner.chat_id).first<{ ai_coaching: number }>();
  if (!finalText || !permitted) {
    await finishAttempt(db, owner.id, claimed, "suppressed");
    return;
  }

  const sendStarted = Date.now();
  let receipt: DeliveryResult;
  try {
    const message = coaching && permitted.ai_coaching ? `${finalText}\n\nCoaching\n${coaching}` : finalText;
    receipt = await deliver(env.TELEGRAM_BOT_TOKEN, owner.chat_id, message);
  } catch {
    receipt = { status: "uncertain" };
  }
  console.log("reminder_" + receipt.status, schedule.kind);
  if (receipt.status === "sent") {
    await finishAttempt(db, owner.id, claimed, "sent", receipt.messageId);
  } else if (receipt.status === "limited") {
    const retryAt = now + Math.max(0, Date.now() - sendStarted) + receipt.retryAfter * 1000;
    await finishAttempt(db, owner.id, claimed, retryAt <= attempt.deadline ? "retry" : "expired", null, retryAt);
  } else {
    await finishAttempt(db, owner.id, claimed, receipt.status);
    if (receipt.status === "blocked") {
      await db.prepare("UPDATE owners SET delivery_enabled = 0 WHERE id = ? AND chat_id = ?")
        .bind(owner.id, owner.chat_id).run();
    }
  }
}

export async function deliverReminders(env: Env, owner: Owner, now: number, deliver = sendTelegram) {
  const { results } = await env.DB.prepare(`
    SELECT schedule_id, occurrence_key, schedule_revision, due_on, deadline, ready_at, state
    FROM reminder_deliveries WHERE owner_id = ? AND state IN ('claimed', 'retry', 'sending') AND ready_at <= ?
    ORDER BY ready_at LIMIT ?
  `).bind(owner.id, now, MAX_DUE_PER_TICK).all<Attempt>();
  for (const attempt of results) await sendAttempt(env, owner, attempt, now, deliver);
}

export async function runReminders(env: Env, now: number, deliver = sendTelegram) {
  if (!env.TELEGRAM_OWNER_ID || env.REMINDER_DELIVERY_PAUSED === "true") return;
  const owner = await readOwner(env.DB, env.TELEGRAM_OWNER_ID);
  if (!owner?.timezone || !owner.chat_id || !owner.delivery_enabled) return;
  await claimReminders(env.DB, owner, now);
  await deliverReminders(env, owner, now, deliver);
}
