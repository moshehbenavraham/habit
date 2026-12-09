import assert from "node:assert/strict";
import test from "node:test";
import { coachingConsent, coachingFor } from "../src/worker/coaching.ts";
import { readOwner, saveHabit, startOwner, validateLog, writeSubmission } from "../src/worker/data.ts";
import type { Env } from "../src/worker/index.ts";
import worker from "../src/worker/index.ts";
import { languageConsent, queueLanguage } from "../src/worker/language-jobs.ts";
import { deleteOwnerData } from "../src/worker/privacy.ts";
import { telegramWebhook } from "../src/worker/telegram.ts";
import { claimReminders, runReminders } from "../src/worker/reminder-delivery.ts";
import { saveClockPreferences, saveSchedule } from "../src/worker/schedules.ts";
import { ownerId, signInitData, telegramUpdate, testDatabase, token, webhookSecret } from "./fixture.ts";

const timezone = "Asia/Jerusalem";
const now = Date.now();

test("coaching requires consent, caches the same report, and falls back when inference fails", async (t) => {
  const db = await testDatabase(t);
  await startOwner(db, ownerId, ownerId);
  let calls = 0;
  const ai = { run: async (_model: unknown, _input: unknown, options: { signal: AbortSignal }) => {
    assert.ok(options.signal instanceof AbortSignal);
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
  const habit = { id: habitId, name: "Walk", unit: "minutes", active_from: "2026-12-07", archived_on: null, activities: [] };
  const event = validateLog([habit], { habitId, quantity: 12, date: "2026-12-07", timezone, occurredAt: due }, "2026-12-07");
  await writeSubmission(db, ownerId, "telegram", "manual-1", [event], due);
  await languageConsent(db, ownerId, true, true);
  await queueLanguage(db, ownerId, "voice-1", null, timezone, due, due, "synthetic-file");
  const owner = (await readOwner(db, ownerId))!;
  await saveSchedule(db, owner, due - 60_000, { kind: "habit", habitId, minute: 21 * 60, weekdays: 127 });
  await claimReminders(db, owner, due);
  await db.prepare("INSERT INTO weekly_coaching VALUES (?, '2026-11-30', 'sample', 'Test coaching')").bind(ownerId).run();
  const env = { DB: db, TELEGRAM_OWNER_ID: ownerId, TELEGRAM_BOT_TOKEN: token } as Env;
  const request = (path: string, method = "GET", body?: unknown, userId = ownerId, signedAt = now) =>
    worker.fetch(new Request("https://habit.test/api/" + path, {
      method, headers: { "X-Telegram-Init-Data": signInitData(signedAt, userId) },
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
  const checkpoint = await db.prepare("SELECT deleted_at FROM deletion_checkpoint WHERE id = 1").first<number>("deleted_at");
  assert.ok(checkpoint && checkpoint >= now);
  const fresh = Math.floor(checkpoint / 1000) * 1000 + 1000;
  for (const path of ["dashboard", "export"]) {
    const revoked = await request(path);
    assert.equal(revoked.status, 401, path);
    assert.match((await revoked.json() as { error: string }).error, /Reopen the Mini App/);
    const unpaired = await request(path, "GET", undefined, ownerId, fresh);
    assert.equal(unpaired.status, 409, path);
    assert.match((await unpaired.json() as { error: string }).error, /Send \/start/);
  }
  assert.equal((await request("data", "DELETE", { confirmation: "DELETE" })).status, 401);
  await runReminders(env, due, async () => { throw Error("deleted delivery must not execute"); });
  for (const table of ["owners", "habits", "habit_goals", "habit_logs", "submissions",
    "schedules", "reminder_deliveries", "language_jobs", "weekly_coaching"]) {
    assert.equal(await db.prepare(`SELECT count(*) AS total FROM ${table}`).first<number>("total"), 0, table);
  }
  await startOwner(db, ownerId, ownerId, checkpoint);
  assert.equal(await readOwner(db, ownerId), null);
  await startOwner(db, ownerId, ownerId, fresh);
  await saveClockPreferences(db, ownerId, "UTC", 0, fresh);
  await languageConsent(db, ownerId, true, true);
  await db.prepare("UPDATE owners SET delivery_enabled = 0 WHERE id = ?").bind(ownerId).run();
  assert.equal((await request("dashboard")).status, 401);
  assert.equal((await request("export")).status, 401);
  assert.equal((await request("data", "DELETE", { confirmation: "DELETE" })).status, 401);
  assert.equal(await deleteOwnerData(db, ownerId, "DELETE", fresh, checkpoint - 1), false);
  assert.equal((await request("dashboard", "GET", undefined, ownerId, fresh)).status, 200);

  const bot = (text: string, id: number, voice = false) => {
    const update = telegramUpdate(text, id, checkpoint - 1000);
    const message = voice ? { ...update.message, voice: { file_id: "old-voice", duration: 3 } } : update.message;
    return telegramWebhook(new Request("https://habit.test/telegram/webhook", {
      method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": webhookSecret },
      body: JSON.stringify({ ...update, message }),
    }), { ...env, TELEGRAM_WEBHOOK_SECRET: webhookSecret, TELEGRAM_BOT_TOKEN: undefined }, fresh);
  };
  for (const [text, id, voice] of [
    ["/start", 7, false], ["/timezone Asia/Jerusalem", 8, false], ["/log 12 Walk", 9, false],
    ["Walked 12 minutes", 10, false], ["", 11, true], ["/clarify 5 12 minutes", 12, false],
  ] as const) {
    assert.deepEqual(await (await bot(text, id, voice)).json(), { ok: true });
  }
  await startOwner(db, ownerId, ownerId, checkpoint - 1000);
  assert.equal((await readOwner(db, ownerId))?.delivery_enabled, 0);
  assert.equal((await readOwner(db, ownerId))?.timezone, "UTC");
  assert.equal(await saveClockPreferences(db, ownerId, "Asia/Jerusalem", undefined, fresh, {
    id: 13, sentAt: checkpoint - 1000,
  }), false);
  assert.equal(await queueLanguage(db, ownerId, "14", "stale job", "UTC", checkpoint - 1000, fresh), false);
  assert.equal(await db.prepare("SELECT count(*) AS total FROM language_jobs").first("total"), 0);
  assert.equal(await db.prepare("SELECT count(*) AS total FROM submissions").first("total"), 0);
});

test("coaching that was already in flight cannot cache a report in a recreated tracker", async (t) => {
  const db = await testDatabase(t);
  await startOwner(db, ownerId, ownerId);
  await coachingConsent(db, ownerId, true);
  const started = Promise.withResolvers<void>();
  const response = Promise.withResolvers<unknown>();
  const ai = { run: () => { started.resolve(); return response.promise; } } as unknown as Ai;
  const get = () => coachingFor(db, ai, ownerId, "2026-11-30", "Old report", [
    { habit: "Old habit", unit: "minutes", total: 90, target: 20, period: "day" },
  ], now);

  const pending = get();
  await started.promise;
  assert.equal(await deleteOwnerData(db, ownerId, "DELETE", now + 1000, now), true);
  await startOwner(db, ownerId, ownerId, now + 2000);
  await coachingConsent(db, ownerId, true);
  response.resolve({ choices: [{ finish_reason: "stop", message: { content: '{"coaching":"Old tip."}' } }] });
  assert.equal(await pending, null);
  assert.equal(await get(), null);
  assert.equal(await db.prepare("SELECT count(*) AS total FROM weekly_coaching").first("total"), 0);
});

test("delayed Mini App writes cannot change a recreated tracker", { timeout: 15_000 }, async (t) => {
  const db = await testDatabase(t);
  const before = Date.now();
  await startOwner(db, ownerId, ownerId);
  await saveClockPreferences(db, ownerId, "UTC", 1, before);
  const env = { DB: db, TELEGRAM_OWNER_ID: ownerId, TELEGRAM_BOT_TOKEN: token } as Env;
  const headers = { "X-Telegram-Init-Data": signInitData(before) };
  const writes = [
    ["preferences", "PUT", { timezone: "Asia/Jerusalem", weekStartsOn: 0 }],
    ["ai-preferences", "PUT", { aiLogging: true, aiVoice: true }],
    ["coaching", "PUT", { enabled: true }],
    ["habits", "POST", { name: "Stale habit", unit: "minutes", period: "day", target: 20, weekdays: 127 }],
    ["schedules", "POST", { kind: "weekly", minute: 1260, weekdays: 2 }],
  ] as const;
  const paused = writes.map(([path, method, payload]) => {
    const entered = Promise.withResolvers<void>();
    const body = Promise.withResolvers<string>();
    class DelayedRequest extends Request {
      override text() {
        entered.resolve();
        return body.promise;
      }
    }
    const response = worker.fetch(new DelayedRequest("https://habit.test/api/" + path, { method, headers }), env);
    return { entered: entered.promise, response, release: () => body.resolve(JSON.stringify(payload)) };
  });
  await Promise.all(paused.map(({ entered }) => entered));
  const deletedAt = Date.now();
  assert.equal(await deleteOwnerData(db, ownerId, "DELETE", deletedAt, before), true);
  await startOwner(db, ownerId, ownerId, deletedAt + 1000);
  await saveClockPreferences(db, ownerId, "UTC", 1, deletedAt + 1000);
  paused.forEach(({ release }) => release());
  for (const { response } of paused) assert.equal((await response).status, 401);
  const fresh = await readOwner(db, ownerId);
  assert.equal(fresh?.timezone, "UTC");
  assert.equal(fresh?.week_starts_on, 1);
  assert.equal(fresh?.ai_logging, 0);
  assert.equal(fresh?.ai_voice, 0);
  assert.equal(fresh?.ai_coaching, 0);
  for (const table of ["habits", "schedules"]) {
    assert.equal(await db.prepare(`SELECT count(*) AS total FROM ${table}`).first("total"), 0);
  }
});

test("dashboard and export check the session in the same snapshot as tracker data", async (t) => {
  const db = await testDatabase(t);
  const before = Date.now() - 4_000;
  await startOwner(db, ownerId, ownerId, before);
  const env = { DB: db, TELEGRAM_OWNER_ID: ownerId, TELEGRAM_BOT_TOKEN: token } as Env;
  const request = (path: string, time: number) => new Request("https://habit.test/api/" + path, {
    headers: { "X-Telegram-Init-Data": signInitData(time) },
  });

  const reads = ["dashboard", "export"].map((path) => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const stalled = new Proxy(db, {
      get(target, key) {
        if (key === "batch") return async (statements: D1PreparedStatement[]) => {
          entered.resolve();
          await release.promise;
          return target.batch(statements);
        };
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const response = worker.fetch(request(path, before), { ...env, DB: stalled });
    return { path, entered: entered.promise, release: release.resolve, response };
  });
  await Promise.all(reads.map(({ entered }) => entered));
  const deletedAt = before + 1_000;
  assert.equal(await deleteOwnerData(db, ownerId, "DELETE", deletedAt, before), true);
  const freshAt = before + 2_000;
  await startOwner(db, ownerId, ownerId, freshAt);
  await saveClockPreferences(db, ownerId, "UTC", 0, freshAt);
  const habitId = await saveHabit(db, ownerId, "2026-12-01", {
    name: "New tracker habit", unit: "minutes", period: "day", target: 12, weekdays: 127,
  });

  for (const read of reads) read.release();
  for (const { path, response } of reads) {
    assert.equal((await response).status, 401, path);
    const current = await worker.fetch(request(path, freshAt), env);
    assert.equal(current.status, 200);
    const snapshot = await current.json() as { habits: { id: string }[]; preferences: { timezone: string } };
    assert.equal(snapshot.preferences.timezone, "UTC");
    assert.deepEqual(snapshot.habits.map(({ id }) => id), [habitId]);
  }
});
