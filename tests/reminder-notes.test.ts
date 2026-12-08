import assert from "node:assert/strict";
import test from "node:test";
import { MAX_REMINDER_NOTES_LENGTH } from "../src/domain/scheduling.ts";
import type { Schedule } from "../src/domain/scheduling.ts";
import { coachingConsent } from "../src/worker/coaching.ts";
import { readOwner, saveHabit, startOwner, writeSubmission } from "../src/worker/data.ts";
import worker from "../src/worker/index.ts";
import type { Env } from "../src/worker/index.ts";
import { runReminders } from "../src/worker/reminder-delivery.ts";
import { readSchedules, saveClockPreferences, saveSchedule } from "../src/worker/schedules.ts";
import { ownerId, signInitData, testDatabase, token } from "./fixture.ts";

const weekly = { kind: "weekly", minute: 21 * 60, weekdays: 2 };
const due = Date.parse("2026-12-07T21:00:00Z");
const before = due - 60_000;

test("the notes migration keeps scheduled reminders and gives them empty notes", async (t) => {
  const db = await testDatabase(t, async (db, filename) => {
    if (filename !== "0006_coaching_and_privacy.sql") return;
    await startOwner(db, ownerId, ownerId);
    await db.prepare(`
      INSERT INTO schedules (id, owner_id, kind, minute, weekdays, timezone, next_due_at, next_due_on)
      VALUES ('existing-recap', ?, 'weekly', ?, ?, 'UTC', ?, '2026-12-07')
    `).bind(ownerId, weekly.minute, weekly.weekdays, due).run();
  });
  const [schedule] = await readSchedules(db, ownerId);
  assert.equal(schedule.id, "existing-recap");
  assert.equal(schedule.notes, "");
  assert.equal(schedule.next_due_at, due);
  assert.equal(schedule.revision, 1);
});

test("the schedule API validates, persists, exports, and clears optional notes", async (t) => {
  const db = await testDatabase(t);
  const now = Date.now();
  await startOwner(db, ownerId, ownerId);
  await saveClockPreferences(db, ownerId, "UTC", 1, now);
  const env = { DB: db, TELEGRAM_OWNER_ID: ownerId, TELEGRAM_BOT_TOKEN: token } as Env;
  const request = (path: string, method = "GET", body?: string, userId = ownerId) => worker.fetch(
    new Request("https://habit.test/api/" + path, {
      method, headers: { "X-Telegram-Init-Data": signInitData(now, userId) }, body,
    }), env,
  );
  const schedules = async (path = "dashboard") => {
    const response = await request(path);
    assert.equal(response.status, 200);
    return (await response.json() as { schedules: Schedule[] }).schedules;
  };
  const create = (notes?: unknown) => request("schedules", "POST", JSON.stringify({ ...weekly, notes }));

  for (const invalid of [null, [], 42, "\0", "\ud800", "a".repeat(MAX_REMINDER_NOTES_LENGTH + 1)]) {
    assert.equal((await create(invalid)).status, 400);
  }
  assert.deepEqual(await schedules(), []);
  const legacyCreate = await create();
  assert.equal(legacyCreate.status, 201);
  assert.equal((await schedules())[0].notes, "");

  // A producer can escape each UTF-16 code unit even though the limit counts Unicode code points.
  const encodedNotes = "\\uD83E\\uDDD8".repeat(MAX_REMINDER_NOTES_LENGTH);
  const created = await request("schedules", "POST", `{${JSON.stringify(weekly).slice(1, -1)},"notes":"${encodedNotes}"}`);
  assert.equal(created.status, 201);
  const { id } = await created.json() as { id: string };
  const storedNotes = "🧘".repeat(MAX_REMINDER_NOTES_LENGTH);
  const current = async () => (await schedules()).find((schedule) => schedule.id === id)!;
  assert.equal((await current()).notes, storedNotes);
  assert.equal((await schedules("export")).find((schedule) => schedule.id === id)?.notes, storedNotes);
  const edit = (revision: number, notes?: string, userId = ownerId) =>
    request("schedules/" + id, "PUT", JSON.stringify({ ...weekly, revision, notes }), userId);
  assert.equal((await edit(1, "Overwritten", "32")).status, 403);
  assert.equal((await edit(1)).status, 200);
  assert.equal((await current()).notes, storedNotes);
  assert.equal((await edit(1, "Stale edit")).status, 400);
  assert.equal((await edit(2, "Review progress\r\nhttps://example.com/weekly")).status, 200);
  assert.equal((await current()).notes, "Review progress\nhttps://example.com/weekly");
  assert.equal((await edit(3, "")).status, 200);
  assert.equal((await current()).notes, "");
});

test("scheduled notes reach Telegram as one message and a definite rate limit retries safely", async (t) => {
  const db = await testDatabase(t);
  await startOwner(db, ownerId, ownerId);
  await saveClockPreferences(db, ownerId, "UTC", 1, before);
  await coachingConsent(db, ownerId, true);
  const owner = (await readOwner(db, ownerId))!;
  const habitId = await saveHabit(db, ownerId, "2026-11-30", {
    name: "Meditate", unit: "minutes", target: 20, period: "day", weekdays: 127,
  });
  const meditation = "Start with <one> breath.\nhttps://example.com/watch?v=abc&autoplay=1";
  const recapEnd = "\nhttps://example.com/weekly";
  const recapNotes = "🧘".repeat(MAX_REMINDER_NOTES_LENGTH - recapEnd.length) + recapEnd;
  await saveSchedule(db, owner, before, {
    kind: "habit", habitId, minute: weekly.minute, weekdays: 127, notes: meditation,
  });
  const weeklyId = await saveSchedule(db, owner, before, {
    ...weekly, minute: weekly.minute + 1, notes: recapNotes,
  });

  const payloads: { method: string; body: Record<string, unknown> }[] = [];
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, options?: RequestInit) => {
    if (typeof input !== "string" || !input.startsWith(`https://api.telegram.org/bot${token}/`)) {
      return realFetch(input, options);
    }
    payloads.push({ method: input.split("/").at(-1)!, body: JSON.parse(String(options?.body)) });
    if (payloads.length === 2) {
      return Response.json({ ok: false, error_code: 429, parameters: { retry_after: 30 } }, { status: 429 });
    }
    return Response.json({ ok: true, result: { message_id: 100 + payloads.length } });
  });
  const ai = { run: async (_model: unknown, prompt: unknown) => {
    assert.doesNotMatch(JSON.stringify(prompt), /example\.com/);
    return { choices: [{ finish_reason: "stop", message: { content: '{"coaching":"Set a short focus goal."}' } }] };
  } } as unknown as Ai;
  const env = { DB: db, AI: ai, TELEGRAM_OWNER_ID: ownerId, TELEGRAM_BOT_TOKEN: token } as Env;
  const tick = (at: number) => runReminders(env, at);

  await Promise.all([tick(due), tick(due)]);
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0].method, "sendMessage");
  assert.equal(payloads[0].body.chat_id, ownerId);
  assert.match(String(payloads[0].body.text), /Meditate/);
  assert.ok(String(payloads[0].body.text).endsWith("\n\n" + meditation));

  await tick(due + 60_000);
  const status = () => db.prepare(`
    SELECT state, ready_at, telegram_message_id FROM reminder_deliveries WHERE schedule_id = ?
  `).bind(weeklyId).first<{ state: string; ready_at: number; telegram_message_id: number | null }>();
  const retry = await status();
  assert.equal(retry?.state, "retry");
  assert.equal(payloads[1].method, "sendRichMessage");
  assert.equal(payloads[1].body.chat_id, ownerId);
  const { blocks } = payloads[1].body.rich_message as { blocks: { type: string; text: string }[] };
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].type, "paragraph");
  assert.match(blocks[0].text, /Week of 2026-11-30/);
  assert.match(blocks[0].text, /Set a short focus goal/);
  assert.ok(blocks[0].text.endsWith("\n\n" + recapNotes));
  assert.ok(retry.ready_at >= due + 90_000);
  await tick(retry.ready_at - 1);
  assert.equal(payloads.length, 2);
  await Promise.all([tick(retry.ready_at), tick(retry.ready_at)]);
  assert.equal(payloads.length, 3);
  assert.deepEqual(payloads[2], payloads[1]);
  assert.deepEqual(await status(), { state: "sent", ready_at: 0, telegram_message_id: 103 });

  const tomorrow = due + 86_400_000;
  await writeSubmission(db, ownerId, "telegram", "completed-meditation", [{
    habitId, date: "2026-12-08", quantityMilli: 20_000, timezone: "UTC", occurredAt: null,
  }], tomorrow - 60_000);
  await tick(tomorrow);
  assert.equal(payloads.length, 3);
});
