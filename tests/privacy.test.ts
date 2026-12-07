import assert from "node:assert/strict";
import test from "node:test";
import { coachingConsent, coachingFor } from "../src/worker/coaching.ts";
import { readOwner, saveHabit, startOwner, validateLog, writeSubmission } from "../src/worker/data.ts";
import type { Env } from "../src/worker/index.ts";
import worker from "../src/worker/index.ts";
import { languageConsent, queueLanguage } from "../src/worker/language-jobs.ts";
import { claimReminders, runReminders } from "../src/worker/reminder-delivery.ts";
import { saveClockPreferences, saveSchedule } from "../src/worker/schedules.ts";
import { ownerId, signInitData, telegramUpdate, testDatabase, token, webhookSecret } from "./fixture.ts";

const timezone = "Asia/Jerusalem";
const now = Date.now();

test("coaching requires consent, caches the same report, and falls back when inference fails", async (t) => {
  const db = await testDatabase(t);
  await startOwner(db, ownerId, ownerId);
  let calls = 0;
  const ai = { run: async () => {
    calls++;
    if (calls === 2) throw Error("quota");
    return { choices: [{ finish_reason: "stop", message: { content: '{"coaching":"Schedule a ten-minute walk."}' } }] };
  } } as unknown as Ai;
  const get = (report: string) => coachingFor(db, ai, ownerId, "2026-11-30", report, [
    { habit: "Walk", unit: "minutes", total: 90, target: 20, period: "day" },
  ]);
  assert.equal(await get("4 days complete"), null);
  assert.equal(calls, 0);
  await coachingConsent(db, ownerId, true);
  assert.equal(await get("4 days complete"), "Schedule a ten-minute walk.");
  assert.equal(await get("4 days complete"), "Schedule a ten-minute walk.");
  assert.equal(calls, 1);
  assert.equal(await get("5 days complete"), null);
  await coachingConsent(db, ownerId, false);
  assert.equal(await get("4 days complete"), null);
  assert.equal(calls, 2);
  assert.equal(await db.prepare("SELECT count(*) AS total FROM weekly_coaching").first<number>("total"), 0);
});

test("export is owner-only and confirmed deletion stops queued work and removes records", async (t) => {
  const db = await testDatabase(t);
  const due = Date.parse("2026-12-07T19:00:00Z");
  await startOwner(db, ownerId, ownerId);
  await saveClockPreferences(db, ownerId, timezone, 1, due - 60_000);
  const habitId = await saveHabit(db, ownerId, "2026-12-07", {
    name: "Walk", unit: "minutes", target: 20, period: "day", weekdays: 127,
  });
  const habit = { id: habitId, name: "Walk", unit: "minutes", active_from: "2026-12-07", archived_on: null };
  const event = validateLog([habit], { habitId, quantity: 12, date: "2026-12-07", timezone, occurredAt: due }, "2026-12-07");
  await writeSubmission(db, ownerId, "telegram", "manual-1", [event], due);
  await languageConsent(db, ownerId, true, true);
  await queueLanguage(db, ownerId, "voice-1", null, timezone, due, due, "synthetic-file");
  const owner = (await readOwner(db, ownerId))!;
  await saveSchedule(db, owner, due - 60_000, { kind: "habit", habitId, minute: 21 * 60, weekdays: 127 });
  await claimReminders(db, owner, due);
  await db.prepare("INSERT INTO weekly_coaching VALUES (?, '2026-11-30', 'sample', 'Test coaching')").bind(ownerId).run();
  const env = { DB: db, TELEGRAM_OWNER_ID: ownerId, TELEGRAM_BOT_TOKEN: token, TELEGRAM_WEBHOOK_SECRET: webhookSecret } as Env;
  const request = (path: string, method = "GET", body?: unknown, userId = ownerId) =>
    worker.fetch(new Request("https://habit.test/api/" + path, {
      method, headers: { "X-Telegram-Init-Data": signInitData(now, userId) },
      body: body === undefined ? undefined : JSON.stringify(body),
    }), env);

  assert.equal((await request("export", "GET", undefined, "32")).status, 403);
  const exported = await request("export");
  assert.ok(exported.ok);
  const body = await exported.text();
  assert.doesNotMatch(body, /synthetic-file|TELEGRAM_BOT_TOKEN|Test coaching/);
  const content = JSON.parse(body);
  assert.equal(content.version, 1);
  assert.equal(content.habits[0].name, "Walk");
  assert.equal(content.goals[0].target_milli, 20_000);
  assert.equal(content.logs[0].quantity_milli, 12_000);
  assert.equal(content.schedules.length, 1);
  assert.equal(content.preferences.timezone, timezone);
  assert.equal((await request("data", "DELETE", { confirmation: "delete" })).status, 400);

  assert.ok((await request("data", "DELETE", { confirmation: "DELETE" })).ok);
  assert.equal((await request("dashboard")).status, 409);
  await runReminders(env, due, async () => { throw Error("deleted delivery must not execute"); });
  for (const table of ["owners", "habits", "habit_goals", "habit_logs", "submissions",
    "schedules", "reminder_deliveries", "language_jobs", "weekly_coaching"]) {
    assert.equal(await db.prepare(`SELECT count(*) AS total FROM ${table}`).first<number>("total"), 0, table);
  }
  const checkpoint = await db.prepare("SELECT deleted_at FROM deletion_checkpoint WHERE id = 1").first<number>("deleted_at");
  assert.ok(checkpoint && checkpoint >= now);
  await startOwner(db, ownerId, ownerId, checkpoint);
  assert.equal(await readOwner(db, ownerId), null);
  await startOwner(db, ownerId, ownerId, checkpoint + 1000);
  assert.ok(await readOwner(db, ownerId));
  const oldUpdate = await worker.fetch(new Request("https://habit.test/telegram/webhook", {
    method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": webhookSecret },
    body: JSON.stringify(telegramUpdate("/timezone UTC", 31, checkpoint - 2000)),
  }), env);
  assert.deepEqual(await oldUpdate.json(), { ok: true });
  assert.equal((await readOwner(db, ownerId))?.timezone, null);
  assert.equal((await request("dashboard")).status, 200);
});
