import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import { localDate } from "../src/domain/calendar.ts";
import { nextOccurrence, wallMinute } from "../src/domain/scheduling.ts";
import type { DeliveryResult } from "../src/worker/bot-api.ts";
import { readOwner, saveHabit, startOwner, validateLog, writeSubmission } from "../src/worker/data.ts";
import worker from "../src/worker/index.ts";
import { coachingConsent } from "../src/worker/coaching.ts";
import { languageConsent, queueLanguage } from "../src/worker/language-jobs.ts";
import type { Env } from "../src/worker/index.ts";
import { claimReminders, deliverReminders, runReminders, sendAttempt } from "../src/worker/reminder-delivery.ts";
import { controlSchedule, readSchedules, saveClockPreferences, saveSchedule } from "../src/worker/schedules.ts";
import { ownerId, testDatabase, token } from "./fixture.ts";

const timezone = "Asia/Jerusalem";
const today = "2026-12-07";
const due = wallMinute(today, 21 * 60, timezone);
const minute = 60_000;

async function setup(t: TestContext) {
  const db = await testDatabase(t);
  await startOwner(db, ownerId, ownerId);
  await saveClockPreferences(db, ownerId, timezone, 1, due - minute);
  const owner = async () => (await readOwner(db, ownerId))!;
  const env = { DB: db, TELEGRAM_OWNER_ID: ownerId, TELEGRAM_BOT_TOKEN: token } as Env;
  const deliveries: string[] = [];
  let result: DeliveryResult = { status: "sent", messageId: 123 };
  const deliver = async (_token: string, _chatId: string, text: string) => {
    deliveries.push(text);
    return result;
  };
  const habit = (name: string) => saveHabit(db, ownerId, "2026-12-01", {
    name, unit: "minutes", target: 20, period: "day", weekdays: 127,
  });
  const create = async (habitId: string) => saveSchedule(db, await owner(), due - minute, {
    kind: "habit", habitId, minute: 21 * 60, weekdays: 127,
  });
  const schedule = async (id: string) => (await readSchedules(db, ownerId)).find((row) => row.id === id)!;
  const status = (id: string) => db.prepare(`
    SELECT state, telegram_message_id, attempt_at FROM reminder_deliveries
    WHERE owner_id = ? AND schedule_id = ? ORDER BY due_on DESC LIMIT 1
  `).bind(ownerId, id).first<{ state: string; telegram_message_id: number | null; attempt_at: number | null }>();
  const retryTime = async (id: string) => {
    const row = await db.prepare(`
      SELECT ready_at FROM reminder_deliveries WHERE owner_id = ? AND schedule_id = ? AND state = 'retry'
    `).bind(ownerId, id).first<{ ready_at: number }>();
    return row!.ready_at;
  };
  const tick = (at: number) => runReminders(env, at, deliver);
  const control = async (id: string, action: string, when: number) => controlSchedule(
    db, await owner(), id, action, (await schedule(id)).revision, when,
  );
  return { db, owner, env, deliveries, deliver, habit, create, schedule, status, retryTime, tick, control,
    result: (value: DeliveryResult) => { result = value; } };
}

test("local recurrence shifts a spring gap and chooses the first autumn occurrence", () => {
  assert.equal(new Date(wallMinute("2026-03-27", 150, timezone)).toISOString(), "2026-03-27T00:00:00.000Z");
  const folded = wallMinute("2026-10-25", 90, timezone);
  assert.equal(new Date(folded).toISOString(), "2026-10-24T22:30:00.000Z");
  assert.equal(nextOccurrence({ timezone, minute: 90, weekdays: 127 }, folded).date, "2026-10-26");
  assert.equal(nextOccurrence({ timezone, minute: 90, weekdays: 1 }, folded).date, "2026-11-01");
});

test("early and concurrent ticks deliver once and reread a completed habit after claiming", async (t) => {
  const fx = await setup(t);
  const walk = await fx.habit("Walk");
  const read = await fx.habit("Read");
  const first = await fx.create(walk);
  const second = await fx.create(read);
  await fx.tick(due - 1);
  assert.equal(fx.deliveries.length, 0);
  assert.equal(await fx.status(first), null);
  await claimReminders(fx.db, await fx.owner(), due);
  const { results: habits } = await fx.db.prepare("SELECT id, name, unit, active_from, archived_on FROM habits").all<{
    id: string; name: string; unit: string; active_from: string; archived_on: string | null;
  }>();
  const event = validateLog(habits, { habitId: read, quantity: 20, date: today, occurredAt: due, timezone }, today);
  await writeSubmission(fx.db, ownerId, "telegram", "complete-before-send", [event], due);
  await Promise.all([fx.tick(due), fx.tick(due)]);
  await fx.tick(due + minute);
  assert.equal(fx.deliveries.length, 1);
  assert.match(fx.deliveries[0], /^🔔 Reminder · Walk/);
  assert.deepEqual(await fx.status(first), { state: "sent", telegram_message_id: 123, attempt_at: due });
  await fx.tick(due + minute);
  assert.equal((await fx.status(second))?.state, "suppressed");
  assert.equal((await fx.schedule(first)).next_due_on, "2026-12-08");
});

test("snooze, rescheduling and cancellation supersede old claims", async (t) => {
  const fx = await setup(t);
  const walk = await fx.habit("Walk");
  const old = await fx.create(walk);
  const snoozed = await fx.create(walk);
  await fx.control(snoozed, "snooze", due - minute);
  await claimReminders(fx.db, await fx.owner(), due);
  assert.equal((await fx.status(old))?.state, "claimed");
  assert.equal(await fx.status(snoozed), null);

  await saveSchedule(fx.db, await fx.owner(), due, {
    kind: "habit", habitId: walk, minute: 21 * 60 + 5, weekdays: 127, revision: (await fx.schedule(old)).revision,
  }, old);
  await deliverReminders(fx.env, await fx.owner(), due, fx.deliver);
  assert.equal((await fx.status(old))?.state, "suppressed");
  await fx.control(old, "cancel", due + minute);
  await fx.tick(due + 14 * minute);
  assert.equal(fx.deliveries.length, 0);
  await fx.tick(due + 15 * minute);
  assert.equal(fx.deliveries.length, 1);
  assert.equal((await fx.status(snoozed))?.state, "sent");
  assert.equal((await fx.schedule(snoozed)).snoozed_until, null);
  assert.equal(await fx.schedule(old), undefined);
});

test("missed slots expire, rate limits retry, and uncertain sends stay final", async (t) => {
  const fx = await setup(t);
  const habit = await fx.habit("Walk");
  const schedule = await fx.create(habit);
  await fx.tick(due + 16 * minute);
  assert.equal((await fx.status(schedule))?.state, "expired");
  assert.equal(fx.deliveries.length, 0);
  const second = (await fx.schedule(schedule)).ready_at;
  fx.result({ status: "limited", retryAfter: 30 });
  await fx.tick(second + 2 * minute);
  assert.equal((await fx.status(schedule))?.state, "retry");
  const retryAt = await fx.retryTime(schedule);
  assert.ok(retryAt >= second + 2 * minute + 30_000);
  await fx.tick(retryAt - 1);
  assert.equal(fx.deliveries.length, 1);
  fx.result({ status: "uncertain" });
  await fx.tick(retryAt);
  assert.equal((await fx.status(schedule))?.state, "uncertain");
  await fx.tick(second + 4 * minute);
  assert.equal(fx.deliveries.length, 2);
  const third = (await fx.schedule(schedule)).ready_at;
  fx.result({ status: "blocked" });
  await fx.tick(third);
  assert.equal((await fx.owner()).delivery_enabled, 0);
  assert.ok((await fx.owner()).chat_id);
  await startOwner(fx.db, ownerId, ownerId);
  assert.equal((await fx.owner()).delivery_enabled, 1);
});

test("preferences reschedule local time atomically and the weekly recap has a stable period", async (t) => {
  const fx = await setup(t);
  const schedule = await saveSchedule(fx.db, await fx.owner(), due - minute, {
    kind: "weekly", minute: 21 * 60, weekdays: 2,
  });
  const before = await fx.schedule(schedule);
  const staleOwner = await fx.owner();
  await saveClockPreferences(fx.db, ownerId, "Europe/London", 1, due - minute);
  const after = await fx.schedule(schedule);
  assert.equal(after.timezone, "Europe/London");
  assert.equal(new Date(after.ready_at).toISOString(), "2026-12-07T21:00:00.000Z");
  assert.equal(after.revision, before.revision + 1);
  await fx.tick(before.ready_at);
  assert.equal(fx.deliveries.length, 0);
  await claimReminders(fx.db, staleOwner, after.ready_at);
  assert.equal(await fx.status(schedule), null);
  assert.equal((await fx.schedule(schedule)).next_due_at, after.next_due_at);
  await fx.tick(after.ready_at);
  assert.match(fx.deliveries[0], /^📊 Weekly summary\nWeek of 2026-11-30/);
  assert.equal((await fx.status(schedule))?.state, "sent");
});

test("changing the week start keeps a snoozed habit occurrence eligible", async (t) => {
  const fx = await setup(t);
  const id = await fx.create(await fx.habit("Walk"));
  await claimReminders(fx.db, await fx.owner(), due);
  await fx.control(id, "snooze", due + minute);
  const snoozed = await fx.schedule(id);

  await saveClockPreferences(fx.db, ownerId, timezone, 0, due + 2 * minute);
  assert.deepEqual(await fx.schedule(id), snoozed);
  await fx.tick(snoozed.ready_at - 1);
  assert.equal(fx.deliveries.length, 0);
  await fx.tick(snoozed.ready_at);
  assert.match(fx.deliveries[0], /Walk/);
  assert.equal((await fx.status(id))?.state, "sent");
  assert.equal((await fx.schedule(id)).next_due_on, "2026-12-08");
});

test("a claimed weekly-target habit uses the current week start when sending", async (t) => {
  const fx = await setup(t);
  const walk = await saveHabit(fx.db, ownerId, "2026-12-01", {
    name: "Walk", unit: "minutes", target: 20, period: "week", weekdays: 127,
  });
  const id = await fx.create(walk);
  await writeSubmission(fx.db, ownerId, "telegram", "sunday-walk", [{
    habitId: walk, date: "2026-12-06", quantityMilli: 20_000, timezone, occurredAt: null,
  }], due);
  const mondayOwner = await fx.owner();
  await claimReminders(fx.db, mondayOwner, due);
  await saveClockPreferences(fx.db, ownerId, timezone, 0, due + minute);

  await deliverReminders(fx.env, mondayOwner, due + minute, fx.deliver);
  assert.equal(fx.deliveries.length, 0);
  assert.equal((await fx.status(id))?.state, "suppressed");
  assert.equal((await fx.schedule(id)).revision, 1);
});

test("changing the week start preserves an overdue recap and never reopens its delivery", async (t) => {
  const fx = await setup(t);
  const id = await saveSchedule(fx.db, await fx.owner(), due - minute, {
    kind: "weekly", minute: 21 * 60, weekdays: 2,
  });
  const mondayOwner = await fx.owner();
  await saveClockPreferences(fx.db, ownerId, timezone, 0, due + 1);
  await claimReminders(fx.db, mondayOwner, due + 1);
  assert.equal(await fx.status(id), null);
  assert.equal((await fx.schedule(id)).next_due_at, due);
  fx.result({ status: "uncertain" });
  await fx.tick(due + 1);
  assert.match(fx.deliveries[0], /Week of 2026-11-29/);
  assert.equal((await fx.status(id))?.state, "uncertain");

  await saveClockPreferences(fx.db, ownerId, timezone, 1, due + minute);
  await fx.tick(due + minute);
  assert.equal(fx.deliveries.length, 1);
  assert.equal((await fx.status(id))?.state, "uncertain");
  assert.equal((await fx.schedule(id)).next_due_on, "2026-12-14");

  fx.result({ status: "sent", messageId: 456 });
  const next = (await fx.schedule(id)).next_due_at;
  await fx.tick(next);
  assert.equal((await fx.status(id))?.telegram_message_id, 456);
  await saveClockPreferences(fx.db, ownerId, timezone, 0, next + 1);
  await fx.tick(next + 1);
  assert.equal(fx.deliveries.length, 2);
  assert.equal((await fx.status(id))?.state, "sent");
});

test("a weekly recap uses its claimed week even when delivered by an older tick", async (t) => {
  const fx = await setup(t);
  const walk = await saveHabit(fx.db, ownerId, "2026-11-29", {
    name: "Walk", unit: "minutes", target: 20, period: "day", weekdays: 127,
  });
  await writeSubmission(fx.db, ownerId, "telegram", "recap-sunday", [{
    habitId: walk, date: "2026-11-29", quantityMilli: 20_000, timezone, occurredAt: null,
  }], due);
  const id = await saveSchedule(fx.db, await fx.owner(), due - minute, {
    kind: "weekly", minute: 21 * 60, weekdays: 2,
  });
  const mondayOwner = await fx.owner();
  await saveClockPreferences(fx.db, ownerId, timezone, 0, due - minute);
  await claimReminders(fx.db, await fx.owner(), due);
  await deliverReminders(fx.env, mondayOwner, due, fx.deliver);

  assert.match(fx.deliveries[0], /Week of 2026-11-29/);
  assert.match(fx.deliveries[0], /1 complete days · 0 partial · 6 missed/);
  assert.equal((await fx.status(id))?.state, "sent");
});

test("snoozing a queued delivery defers that occurrence rather than tomorrow's", async (t) => {
  const fx = await setup(t);
  const id = await fx.create(await fx.habit("Walk"));
  await claimReminders(fx.db, await fx.owner(), due);
  assert.equal((await fx.status(id))?.state, "claimed");
  await fx.control(id, "snooze", due + minute);
  assert.equal((await fx.schedule(id)).ready_at, due + 16 * minute);
  await fx.tick(due + 15 * minute);
  assert.equal(fx.deliveries.length, 0);
  await fx.tick(due + 16 * minute);
  assert.equal((await fx.status(id))?.state, "sent");
  assert.equal((await fx.schedule(id)).snoozed_until, null);
  assert.equal((await fx.schedule(id)).next_due_on, "2026-12-08");
});

test("rule-preserving edits keep unclaimed and snoozed reminder occurrences", async (t) => {
  const fx = await setup(t);
  const habitId = await fx.habit("Walk");
  const edit = async (id: string, at: number, notes: string) => saveSchedule(fx.db, await fx.owner(), at, {
    kind: "habit", habitId, minute: 21 * 60, weekdays: 127, revision: (await fx.schedule(id)).revision, notes,
  }, id);

  const overdue = await fx.create(habitId);
  await edit(overdue, due + minute, "New notes for the due reminder");
  assert.equal((await fx.schedule(overdue)).next_due_at, due);
  await fx.tick(due + minute);
  assert.match(fx.deliveries[0], /New notes for the due reminder$/);

  const snoozed = await fx.create(habitId);
  await claimReminders(fx.db, await fx.owner(), due);
  await fx.control(snoozed, "snooze", due + minute);
  const before = await fx.schedule(snoozed);
  await edit(snoozed, due + 2 * minute, "New notes while snoozed");
  const after = await fx.schedule(snoozed);
  assert.equal(after.revision, before.revision + 1);
  assert.equal(after.ready_at, before.ready_at);
  assert.equal(after.next_due_at, before.next_due_at);
  await fx.tick(before.ready_at - 1);
  assert.equal(fx.deliveries.length, 1);
  await Promise.all([fx.tick(before.ready_at), fx.tick(before.ready_at)]);
  assert.equal(fx.deliveries.length, 2);
  assert.match(fx.deliveries[1], /New notes while snoozed$/);
  assert.equal((await fx.status(snoozed))?.state, "sent");
});

test("editing notes during an in-flight send preserves a definite rate-limit retry", async (t) => {
  const fx = await setup(t);
  const habitId = await fx.habit("Walk");
  const id = await fx.create(habitId);
  let sentText = "";
  await runReminders(fx.env, due, async (_token, _chatId, text) => {
    sentText = text;
    await saveSchedule(fx.db, await fx.owner(), due + 1, {
      kind: "habit", habitId, minute: 21 * 60, weekdays: 127, revision: (await fx.schedule(id)).revision,
      notes: "Notes added while sending",
    }, id);
    return { status: "limited", retryAfter: 30 };
  });
  assert.doesNotMatch(sentText, /Notes added while sending/);
  assert.equal((await fx.status(id))?.state, "retry");
  const retryAt = await fx.retryTime(id);
  await fx.tick(retryAt - 1);
  assert.deepEqual(fx.deliveries, []);
  await Promise.all([fx.tick(retryAt), fx.tick(retryAt)]);
  assert.equal(fx.deliveries.length, 1);
  assert.match(fx.deliveries[0], /Notes added while sending$/);
  assert.equal((await fx.status(id))?.telegram_message_id, 123);
});

test("catch-up delivers the latest eligible occurrence after downtime, including the deadline", async (t) => {
  const fx = await setup(t);
  const habitId = await fx.habit("Catch-up");
  const schedule = await saveSchedule(fx.db, await fx.owner(), due - 24 * 60 * minute - minute, {
    kind: "habit", habitId, minute: 21 * 60, weekdays: 127,
  });
  assert.equal((await fx.schedule(schedule)).next_due_on, "2026-12-06");
  const resumed = due + 15 * minute;
  await Promise.all([fx.tick(resumed), fx.tick(resumed)]);
  assert.equal(fx.deliveries.length, 1);
  assert.match(fx.deliveries[0], /Catch-up/);
  assert.equal((await fx.status(schedule))?.state, "sent");
  assert.equal((await fx.schedule(schedule)).next_due_on, "2026-12-08");
});

test("snoozing a rate-limited occurrence preserves it and its following recurrence", async (t) => {
  const fx = await setup(t);
  const schedule = await fx.create(await fx.habit("Walk"));
  fx.result({ status: "limited", retryAfter: 60 });
  await fx.tick(due);
  assert.equal((await fx.status(schedule))?.state, "retry");
  const following = (await fx.schedule(schedule)).next_due_at;

  const retryAt = await fx.retryTime(schedule);
  await fx.control(schedule, "snooze", due + 30_000);
  const postponed = (await fx.schedule(schedule)).ready_at;
  assert.equal(postponed, retryAt + 15 * minute);
  assert.equal((await fx.schedule(schedule)).snoozed_until, postponed);
  assert.equal((await fx.schedule(schedule)).next_due_at, following);

  fx.result({ status: "sent", messageId: 124 });
  await fx.tick(postponed - 1);
  assert.equal(fx.deliveries.length, 1);
  await Promise.all([fx.tick(postponed), fx.tick(postponed)]);
  assert.equal(fx.deliveries.length, 2);
  assert.equal((await fx.status(schedule))?.telegram_message_id, 124);
  assert.equal((await fx.schedule(schedule)).ready_at, following);
  assert.equal((await fx.schedule(schedule)).snoozed_until, null);
});

test("a stale send attempt cannot suppress a newer rate-limit retry", async (t) => {
  const fx = await setup(t);
  const id = await fx.create(await fx.habit("Walk"));
  fx.result({ status: "limited", retryAfter: 30 });
  await fx.tick(due);
  const previous = await fx.db.prepare(`
    SELECT d.*, s.kind, s.habit_id, s.notes FROM reminder_deliveries d JOIN schedules s ON s.id = d.schedule_id
    WHERE d.owner_id = ? AND d.schedule_id = ?
  `).bind(ownerId, id).first<Parameters<typeof sendAttempt>[2]>();
  assert.ok(previous);
  await fx.tick(previous.ready_at);
  const latest = await fx.retryTime(id);
  assert.ok(latest > previous.ready_at);
  await sendAttempt(fx.env, await fx.owner(), previous, previous.ready_at, fx.deliver);
  assert.equal(await fx.retryTime(id), latest);
  assert.equal(fx.deliveries.length, 2);
  fx.result({ status: "sent", messageId: 912 });
  await fx.tick(latest);
  assert.equal((await fx.status(id))?.telegram_message_id, 912);
});

test("legacy schedules drain within the 15-minute window with at most two sends per tick", async (t) => {
  const fx = await setup(t);
  const habitId = await fx.habit("Walk");
  await fx.db.batch(Array.from({ length: 20 }, (_, index) => fx.db.prepare(`
    INSERT INTO schedules (id, owner_id, habit_id, kind, minute, weekdays, timezone, next_due_at, next_due_on)
    VALUES (?, ?, ?, 'habit', ?, 127, ?, ?, ?)
  `).bind(`legacy-${index}`, ownerId, habitId, 21 * 60, timezone, due, today)));
  for (let offset = 0; offset <= 15; offset++) {
    // Reserve the worst-case four ticks for language recovery.
    if (offset % 5 === 0) continue;
    const delivered = fx.deliveries.length;
    await fx.tick(due + offset * minute);
    assert.ok(fx.deliveries.length - delivered <= 2);
  }
  const sent = await fx.db.prepare("SELECT count(*) AS total FROM reminder_deliveries WHERE state = 'sent'").first("total");
  assert.equal(sent, 20);
  assert.equal(fx.deliveries.length, 20);
});

test("a recovery-priority tick processes language while a reminder remains due", async (t) => {
  const fx = await setup(t);
  const now = Date.now();
  const day = localDate(now, timezone);
  const habitId = await saveHabit(fx.db, ownerId, day, {
    name: "Priority", unit: "minutes", target: 20, period: "day", weekdays: 127,
  });
  const id = await fx.create(habitId);
  await fx.db.prepare("UPDATE schedules SET next_due_at = ?, next_due_on = ? WHERE id = ?")
    .bind(now - minute, day, id).run();
  const { results: habits } = await fx.db.prepare("SELECT id, name, unit, active_from, archived_on FROM habits")
    .all<Parameters<typeof validateLog>[0][number]>();
  const completed = validateLog(habits, { habitId, quantity: 20, date: day, timezone, occurredAt: now }, day);
  await writeSubmission(fx.db, ownerId, "telegram", "completed-priority-fixture", [completed], now);
  await languageConsent(fx.db, ownerId, true);
  await queueLanguage(fx.db, ownerId, "priority-ai", "Walked twenty minutes", timezone, now, now);
  let calls = 0;
  const env = { ...fx.env, AI: { run: async () => { calls++; throw Error("fixture failure"); } } } as unknown as Env;
  await worker.scheduled({ cron: "* * * * *", scheduledTime: Math.floor(now / (5 * minute)) * 5 * minute, noRetry() {} }, env);
  assert.equal(calls, 1);
  assert.equal(await fx.status(id), null);
});

test("timezone changes clear the old local snooze without changing the new wall time", async (t) => {
  const fx = await setup(t);
  await saveClockPreferences(fx.db, ownerId, "Europe/London", 1, due - 2 * minute);
  const id = await fx.create(await fx.habit("Walk"));
  await fx.control(id, "snooze", due - minute);
  const before = await fx.schedule(id);
  assert.ok(before.snoozed_until && before.ready_at > before.next_due_at);
  await saveClockPreferences(fx.db, ownerId, "Africa/Lagos", 1, due);
  const after = await fx.schedule(id);
  assert.equal(after.snoozed_until, null);
  assert.equal(after.ready_at, wallMinute(today, 21 * 60, "Africa/Lagos"));
  assert.ok(after.ready_at < before.ready_at);
});

test("a long weekly summary keeps its text valid at an emoji boundary", async (t) => {
  const fx = await setup(t);
  const headline = "Week of 2026-11-30\n0 complete days · 1 partial · 6 missed";
  const firstNames = Array.from({ length: 37 }, (_, index) => String(index).padStart(2, "0").padEnd(80, "x"));
  const prefix = [headline, ...firstNames.map((name) => name + " · 1 units")].join("\n") + "\n";
  const lastNamePrefix = "z".repeat(3499 - prefix.length);
  const names = [...firstNames, lastNamePrefix + "🧘"];
  const habitIds = await Promise.all(names.map((name) => saveHabit(fx.db, ownerId, "2026-11-30", {
    name, unit: "units", target: 20, period: "day", weekdays: 127,
  })));
  for (let offset = 0; offset < habitIds.length; offset += 8) {
    await writeSubmission(fx.db, ownerId, "dashboard", "weekly-recap-" + offset,
      habitIds.slice(offset, offset + 8).map((habitId) => ({
        habitId, date: "2026-12-06", quantityMilli: 1_000, timezone, occurredAt: null,
      })), due - minute);
  }
  await saveSchedule(fx.db, await fx.owner(), due - minute, {
    kind: "weekly", minute: 21 * 60, weekdays: 2, notes: "Full notes still follow the report.",
  });
  await fx.tick(due);
  assert.equal(fx.deliveries.length, 1);
  assert.equal(fx.deliveries[0].isWellFormed(), true);
  assert.equal(fx.deliveries[0], "📊 Weekly summary\n" + prefix + lastNamePrefix + "\n\nFull notes still follow the report.");
});

test("weekly retry backoff starts after coaching and Telegram finish", async (t) => {
  const fx = await setup(t);
  await fx.habit("Walk");
  await coachingConsent(fx.db, ownerId, true);
  const id = await saveSchedule(fx.db, await fx.owner(), due - minute, {
    kind: "weekly", minute: 21 * 60, weekdays: 2,
  });
  const realNow = Date.now.bind(Date);
  let elapsed = 0;
  const clock = t.mock.method(Date, "now", () => realNow() + elapsed);
  const env = { ...fx.env, AI: { run: async () => {
    elapsed += 12_000;
    return { choices: [{ finish_reason: "stop", message: { content: '{"coaching":"Keep walking."}' } }] };
  } } } as unknown as Env;
  try {
    await runReminders(env, due, async (_token, _chat, text) => {
      assert.match(text, /^📊 Weekly summary/);
      assert.match(text, /💡 Coaching\nKeep walking\./);
      elapsed += 2000;
      return { status: "limited", retryAfter: 30 };
    });
    assert.ok(await fx.retryTime(id) >= due + 44_000);
  } finally {
    clock.mock.restore();
  }
});
