import assert from "node:assert/strict";
import test from "node:test";
import { localDate } from "../src/domain/calendar.ts";
import { progressOn } from "../src/domain/habits.ts";
import type { CheckInSaved, TrackerData } from "../src/domain/habits.ts";
import worker from "../src/worker/index.ts";
import { dashboardApi } from "../src/worker/api.ts";
import { archiveHabit, saveHabit, startOwner } from "../src/worker/data.ts";
import { saveClockPreferences } from "../src/worker/schedules.ts";
import { telegramWebhook } from "../src/worker/telegram.ts";
import type { Env } from "../src/worker/index.ts";
import { ownerId, signInitData, telegramUpdate, testDatabase, token, webhookSecret } from "./fixture.ts";

const shell = {
  ASSETS: { fetch: () => Promise.resolve(new Response("Mini App")) },
} as unknown as Env;

test("reserved paths reach the Worker and other paths can use assets", async () => {
  for (const [path, status] of [["/api", 404], ["/api/unknown", 403], ["/telegram/webhook", 405]] as const) {
    const result = await worker.fetch(new Request(new URL(path, "https://habit.test")), shell);
    assert.equal(result.status, status);
    assert.equal(result.headers.get("Content-Type"), "application/json");
  }
  const asset = await worker.fetch(new Request("https://habit.test/history"), shell);
  assert.equal(await asset.text(), "Mini App");
});

test("authentication happens before touching database bindings", async () => {
  const now = Date.now();
  const env = { ...shell, TELEGRAM_OWNER_ID: ownerId, TELEGRAM_BOT_TOKEN: token };
  const valid = signInitData(now);
  for (const [raw, status] of [
    ["", 401],
    [valid.replace("Test+Owner", "Other+Owner"), 401],
    [valid + "&auth_date=123", 401],
    [signInitData(now - 3_601_000), 401],
    [signInitData(now, "102"), 403],
  ] as const) {
    const result = await worker.fetch(new Request("https://habit.test/api/dashboard", {
      headers: { "X-Telegram-Init-Data": raw },
    }), env);
    assert.equal(result.status, status);
  }
});

test("habit activities survive upgrade and protect newer changes from a stale editor", async (t) => {
  const existingId = crypto.randomUUID();
  const submissionId = crypto.randomUUID();
  const now = Date.now();
  const timezone = "Asia/Jerusalem";
  const today = localDate(now, timezone);
  const db = await testDatabase(t, async (legacy, filename) => {
    if (filename !== "0007_reminder_notes.sql") return;
    await startOwner(legacy, ownerId, ownerId);
    await saveClockPreferences(legacy, ownerId, timezone, 1, now);
    await legacy.batch([
      legacy.prepare("INSERT INTO habits (id, owner_id, name, name_key, unit, active_from) VALUES (?, ?, ?, ?, ?, ?)")
        .bind(existingId, ownerId, "🌿", "🌿", "minutes", today),
      legacy.prepare("INSERT INTO habit_goals VALUES (?, ?, ?, 'day', 20000, 127)")
        .bind(ownerId, existingId, today),
      legacy.prepare("INSERT INTO submissions VALUES (?, ?, 'telegram', 'legacy-entry', 'complete', '[]', ?)")
        .bind(submissionId, ownerId, now),
      legacy.prepare("INSERT INTO habit_logs VALUES (?, ?, ?, ?, 0, 5000, ?, ?, ?)")
        .bind(crypto.randomUUID(), ownerId, existingId, submissionId, today, timezone, now),
    ]);
  });
  const env = { ...shell, DB: db, TELEGRAM_OWNER_ID: ownerId, TELEGRAM_BOT_TOKEN: token };
  const web = (path: string, method = "GET", body?: unknown) => worker.fetch(
    new Request("https://habit.test/api/" + path, {
      method, headers: { "X-Telegram-Init-Data": signInitData(now) },
      body: body === undefined ? undefined : JSON.stringify(body),
    }), env);
  const data = async (path = "dashboard") => {
    const response = await web(path);
    assert.equal(response.status, 200);
    return await response.json() as TrackerData;
  };
  const getHabit = async (id = existingId, path = "dashboard") => (await data(path)).habits.find((habit) => habit.id === id)!;
  const habit = { name: "🌿", unit: "minutes", target: 20, period: "day", weekdays: 127 };
  assert.deepEqual((await getHabit()).activities, []);
  assert.equal(progressOn(await data(), today, 1)[0].total, 5_000);
  const edit = (body: unknown, id = existingId) => web("habits/" + id, "PUT", body);
  assert.equal((await edit({ ...habit, activities: [" Walk ", "ｗａｌｋ", "Hike"], expectedActivities: [] })).status, 200);
  assert.deepEqual((await getHabit(existingId, "export")).activities, ["Walk", "Hike"]);
  assert.equal((await edit({ ...habit, name: "Clear My Head" })).status, 200);
  assert.deepEqual((await getHabit()).activities, ["Walk", "Hike"]);

  const blind = await edit({ ...habit, name: "Blind", target: 40, activities: [] });
  assert.equal(blind.status, 400);
  const stale = await edit({ ...habit, name: "Stale", target: 40, activities: [], expectedActivities: ["Walk"] });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json() as { code: string }).code, "activities_changed");
  assert.equal((await getHabit()).name, "Clear My Head");
  assert.equal((await data()).goals[0].target_milli, 20_000);
  assert.equal((await edit({ ...habit, activities: [], expectedActivities: ["Walk", "Hike"] })).status, 200);
  assert.deepEqual((await getHabit()).activities, []);

  for (const activities of [[5], Array(9).fill("walk"), ["a".repeat(81)], ["\uD800"], ["e\u0301".repeat(41)]]) {
    assert.equal((await web("habits", "POST", { ...habit, name: "Invalid", activities })).status, 400);
  }
  const created = await web("habits", "POST", { ...habit, name: "Cardio", activities: ["Jog"] });
  assert.equal(created.status, 201);
  const { id } = await created.json() as { id: string };
  const cardio = { ...habit, name: "Cardio" };
  assert.equal((await edit({ ...cardio, activities: ["jog"], expectedActivities: ["Jog"] }, id)).status, 200);
  assert.deepEqual((await getHabit(id)).activities, ["jog"]);
  const competing = [
    { ...cardio, activities: ["jog", "Run"], target: 15, expectedActivities: ["jog"] },
    { ...cardio, activities: ["Swim"], target: 25, expectedActivities: ["jog"] },
  ];
  const results = await Promise.all(competing.map((change) => edit(change, id)));
  assert.deepEqual(results.map((response) => response.status).sort(), [200, 409]);
  const winner = competing[results.findIndex((response) => response.status === 200)];
  assert.deepEqual((await getHabit(id)).activities, winner.activities);
  assert.equal((await data()).goals.find((goal) => goal.habit_id === id)?.target_milli, winner.target * 1000);

  assert.equal((await web("data", "DELETE", { confirmation: "DELETE" })).status, 200);
  assert.equal(await db.prepare("SELECT id FROM habits").first(), null);
});

test("Telegram and Mini App share entries, preserve ownership, and deduplicate retries", async (t) => {
  const db = await testDatabase(t);
  const env = {
    ...shell, DB: db, TELEGRAM_OWNER_ID: ownerId, TELEGRAM_WEBHOOK_SECRET: webhookSecret, TELEGRAM_BOT_TOKEN: token,
  };
  const now = Date.now();
  const web = (path: string, method = "GET", data?: unknown, id = ownerId) => worker.fetch(
    new Request(new URL("/api/" + path, "https://habit.test"), {
      method, headers: { "X-Telegram-Init-Data": signInitData(now, id) },
      body: data === undefined ? undefined : JSON.stringify(data),
    }), env);
  const bot = (text: string, id: number, sender = ownerId, type = "private", secret = webhookSecret) =>
    worker.fetch(new Request("https://habit.test/telegram/webhook", {
      method: "POST",
      headers: { "X-Telegram-Bot-Api-Secret-Token": secret },
      body: JSON.stringify(telegramUpdate(text, id, now, sender, type)),
    }), env);

  assert.equal((await web("dashboard")).status, 409);
  assert.equal((await bot("/start", 1, ownerId, "private", "wrong")).status, 401);
  assert.deepEqual(await (await bot("/start", 2, ownerId, "group")).json(), { ok: true });
  assert.deepEqual(await (await bot("/start", 3, "23")).json(), { ok: true });
  assert.equal((await web("dashboard")).status, 409);
  assert.match((await (await bot("/start", 4)).json() as { text: string }).text, /timezone/);
  assert.equal((await web("preferences", "PUT", { timezone: "Asia/Jerusalem", weekStartsOn: 1 })).status, 200);
  const created = await web("habits", "POST", {
    name: "Walk", unit: "minutes", target: 20, period: "day", weekdays: 127,
  });
  assert.equal(created.status, 201);
  const { id } = await created.json() as { id: string };
  const partial = (await (await bot("/log 12 Walk", 5)).json() as { text: string }).text;
  assert.match(partial, /^✅ Logged 12/);
  assert.doesNotMatch(partial, /🏆|🎉/u);
  assert.deepEqual(await (await bot("/log 12 Walk", 5)).json(), { ok: true });
  const first = await (await web("dashboard")).json() as { today: string; logs: unknown[] };
  assert.equal(first.logs.length, 1);
  const payload = { habitId: id, quantity: 8, operationId: crypto.randomUUID() };
  const completed = await web("logs", "POST", payload);
  assert.equal(completed.status, 201);
  assert.deepEqual(await completed.json(), {
    saved: true,
    message: `✅ Check-in saved.\n🏆 Walk complete for ${first.today}.\n` +
      `🎉 You did it! You completed every habit scheduled for ${first.today}. Take a moment to enjoy it!`,
  });
  const retry = await web("logs", "POST", payload);
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), { saved: true, message: "✅ Check-in saved." });
  assert.equal((await web("logs", "POST", { ...payload, quantity: 9 })).status, 409);
  assert.equal((await web("logs", "POST", { ...payload, operationId: crypto.randomUUID() }, "23")).status, 403);
  assert.match((await (await bot("/today", 6)).json() as { text: string }).text, /✓ Walk · 20\/20/);
  const reloaded = await (await web("dashboard")).json() as {
    logs: { id: string; quantity_milli: number }[];
  };
  assert.equal(reloaded.logs.length, 2);
  const correction = reloaded.logs.find((log) => log.quantity_milli === 8_000)!;
  assert.equal((await web("logs/" + correction.id, "PUT", { quantity: 4, date: first.today })).status, 200);
  assert.match((await (await bot("/today", 7)).json() as { text: string }).text, /Walk · 16\/20/);
  assert.match((await (await bot("/timezone Asia/Jerusalem", 8)).json() as { text: string }).text, /Timezone saved/);
  assert.equal((await web("preferences", "PUT", { timezone: "UTC", weekStartsOn: 0 })).status, 200);
  assert.deepEqual(await (await bot("/timezone Asia/Jerusalem", 8)).json(), { ok: true });
  const current = async () => {
    const { preferences: { timezone, weekStartsOn } } = await (await web("dashboard")).json() as {
      preferences: { timezone: string; weekStartsOn: number };
    };
    return { timezone, weekStartsOn };
  };
  assert.deepEqual(await current(), { timezone: "UTC", weekStartsOn: 0 });
  assert.match((await (await bot("/timezone Asia/Jerusalem", 9)).json() as { text: string }).text, /Timezone saved/);
  assert.deepEqual(await current(), { timezone: "Asia/Jerusalem", weekStartsOn: 0 });
});

test("overlapping check-ins celebrate a weekly goal and the last scheduled habit once", async (t) => {
  const db = await testDatabase(t);
  const env = {
    ...shell, DB: db, TELEGRAM_OWNER_ID: ownerId, TELEGRAM_WEBHOOK_SECRET: webhookSecret, TELEGRAM_BOT_TOKEN: token,
  };
  const monday = "2026-12-07";
  const now = Date.parse(monday + "T12:00:00Z");
  await startOwner(db, ownerId, ownerId);
  await saveClockPreferences(db, ownerId, "Asia/Jerusalem", 0, now);
  const daily = { unit: "minutes", period: "day", target: 10, weekdays: 2 };
  await saveHabit(db, ownerId, "2026-12-06", { ...daily, name: "Stretch" });
  const walk = await saveHabit(db, ownerId, "2026-12-06", { ...daily, name: "Walk", period: "week" });
  await saveHabit(db, ownerId, "2026-12-06", { ...daily, name: "Read", weekdays: 4 });

  const bot = async (text: string, id: number) => {
    const response = await telegramWebhook(new Request("https://habit.test/telegram/webhook", {
      method: "POST",
      headers: { "X-Telegram-Bot-Api-Secret-Token": webhookSecret },
      body: JSON.stringify(telegramUpdate(text, id, now)),
    }), env, now);
    return (await response.json() as { text: string }).text;
  };
  const web = async () => {
    const response = await dashboardApi(new Request("https://habit.test/api/logs", {
      method: "POST",
      headers: { "X-Telegram-Init-Data": signInitData(now) },
      body: JSON.stringify({ operationId: crypto.randomUUID(), habitId: walk, quantity: 1, expectedToday: monday }),
    }), env, "/api/logs", now);
    assert.equal(response.status, 201);
    return (await response.json() as CheckInSaved).message;
  };

  const offDay = await bot("/log 10 Read @2026-12-06", 1);
  assert.match(offDay, /🏆 Read complete for 2026-12-06/);
  assert.doesNotMatch(offDay, /🎉/u);
  assert.doesNotMatch(await bot("/log 9 Walk @2026-12-06", 2), /🏆|🎉/u);
  const individual = await bot("/log 10 Stretch", 3);
  assert.match(individual, /🏆 Stretch complete for 2026-12-07/);
  assert.doesNotMatch(individual, /🎉/u);

  const feedback = await Promise.all([bot("/log 1 Walk", 4), web()]);
  assert.ok(feedback.every((message) => message.startsWith("✅")));
  assert.equal(feedback.filter((message) => /🏆 Walk reached its weekly goal for the week of 2026-12-06/.test(message)).length, 1);
  assert.equal(feedback.filter((message) => /🎉 You did it! You completed every habit scheduled for 2026-12-07/.test(message)).length, 1);
  assert.doesNotMatch(await bot("/log 1 Walk", 5), /🏆|🎉/u);
});

test("backdated check-ins compare the whole weekly goal without repeating a trophy", async (t) => {
  const db = await testDatabase(t);
  const now = Date.parse("2026-12-11T12:00:00Z");
  const env = {
    ...shell, DB: db, TELEGRAM_OWNER_ID: ownerId, TELEGRAM_WEBHOOK_SECRET: webhookSecret, TELEGRAM_BOT_TOKEN: token,
  };
  await startOwner(db, ownerId, ownerId);
  await saveClockPreferences(db, ownerId, "Asia/Jerusalem", 1, now);
  const goal = { unit: "minutes", period: "week", target: 10, weekdays: 127 };
  const walk = await saveHabit(db, ownerId, "2026-12-07", { ...goal, name: "Walk" });
  const read = await saveHabit(db, ownerId, "2026-12-07", { ...goal, name: "Read" });
  const web = async (habitId: string, quantity: number, date: string) => {
    const response = await dashboardApi(new Request("https://habit.test/api/logs", {
      method: "POST",
      headers: { "X-Telegram-Init-Data": signInitData(now) },
      body: JSON.stringify({ operationId: crypto.randomUUID(), habitId, quantity, date }),
    }), env, "/api/logs", now);
    assert.equal(response.status, 201);
    return (await response.json() as CheckInSaved).message;
  };
  const bot = async (quantity: number, date: string, id: number) => {
    const response = await telegramWebhook(new Request("https://habit.test/telegram/webhook", {
      method: "POST",
      headers: { "X-Telegram-Bot-Api-Secret-Token": webhookSecret },
      body: JSON.stringify(telegramUpdate(`/log ${quantity} Read @${date}`, id, now)),
    }), env, now);
    return (await response.json() as { text: string }).text;
  };
  assert.doesNotMatch(await web(walk, 6, "2026-12-09"), /🏆/u);
  assert.match(await web(walk, 4, "2026-12-07"), /🏆 Walk reached its weekly goal/u);
  assert.doesNotMatch(await web(walk, 6, "2026-12-07"), /🏆/u);
  assert.match(await web(read, 10, "2026-12-09"), /🏆 Read reached its weekly goal/u);
  assert.doesNotMatch(await bot(10, "2026-12-07", 123), /🏆/u);
  const swim = await saveHabit(db, ownerId, "2026-12-07", { ...goal, name: "Swim" });
  await saveHabit(db, ownerId, "2026-12-09", { ...goal, name: "Swim", target: 8 }, swim);
  const revised = await web(swim, 10, "2026-12-07");
  assert.equal(revised.match(/🏆 Swim reached its weekly goal/gu)?.length, 1);
});

test("quick check-ins use the owner's current day and retries retain their original receipt", async (t) => {
  const db = await testDatabase(t);
  const env = { ...shell, DB: db, TELEGRAM_OWNER_ID: ownerId, TELEGRAM_BOT_TOKEN: token };
  const oldDay = "2026-12-06";
  const newDay = "2026-12-07";
  const beforeMidnight = Date.parse("2026-12-06T21:59:59Z");
  const afterMidnight = Date.parse("2026-12-06T22:00:01Z");
  const initData = signInitData(beforeMidnight);
  const web = (path: string, now: number, body?: unknown, requestEnv = env) => dashboardApi(
    new Request("https://habit.test" + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { "X-Telegram-Init-Data": initData },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    requestEnv, path, now,
  );

  await startOwner(db, ownerId, ownerId);
  await saveClockPreferences(db, ownerId, "Asia/Jerusalem", 1, beforeMidnight);
  const habitId = await saveHabit(db, ownerId, oldDay, {
    name: "Walk", unit: "minutes", period: "day", target: 20, weekdays: 127,
  });
  assert.equal((await (await web("/api/dashboard", beforeMidnight)).json() as { today: string }).today, oldDay);

  const log = (now: number, payload: unknown) => web("/api/logs", now, payload);
  const before = { operationId: crypto.randomUUID(), habitId, quantity: 3 };
  const after = { operationId: crypto.randomUUID(), habitId, quantity: 4 };
  assert.equal((await log(beforeMidnight, before)).status, 201);
  assert.equal((await log(afterMidnight, before)).status, 200);
  assert.equal((await log(afterMidnight, after)).status, 201);
  assert.equal((await log(afterMidnight, { ...after, quantity: 7 })).status, 409);
  assert.equal((await log(afterMidnight, { ...after, habitId: crypto.randomUUID() })).status, 409);
  assert.equal((await log(afterMidnight, { ...after, date: oldDay })).status, 409);

  const rollover = { operationId: crypto.randomUUID(), habitId, quantity: 5, expectedToday: oldDay };
  assert.equal((await log(beforeMidnight, rollover)).status, 201);
  assert.equal((await log(afterMidnight, rollover)).status, 200);
  const stale = await log(afterMidnight, { ...rollover, operationId: crypto.randomUUID() });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json() as { code: string }).code, "day_changed");
  const overlapping = { ...rollover, operationId: crypto.randomUUID() };
  const writeReached = Promise.withResolvers<void>();
  const releaseWrite = Promise.withResolvers<void>();
  const paused = {
    ...env,
    DB: {
      prepare: db.prepare.bind(db),
      batch: async (statements: D1PreparedStatement[]) => {
        writeReached.resolve();
        await releaseWrite.promise;
        return db.batch(statements);
      },
    } as D1Database,
  };
  const firstSave = web("/api/logs", beforeMidnight, overlapping, paused);
  try {
    await Promise.race([writeReached.promise, firstSave.then(() => assert.fail("Expected the first save to reach D1"))]);
    const lateRetry = await log(afterMidnight, overlapping);
    assert.equal(lateRetry.status, 409);
    assert.equal((await lateRetry.json() as { code: string }).code, "day_changed");
  } finally {
    releaseWrite.resolve();
  }
  const rejected = await firstSave;
  assert.equal(rejected.status, 409);
  assert.equal((await rejected.json() as { code: string }).code, "day_changed");

  const current = { operationId: crypto.randomUUID(), habitId, quantity: 6, expectedToday: newDay };
  assert.equal((await log(afterMidnight, current)).status, 201);
  await assert.rejects(log(afterMidnight, { ...current, operationId: crypto.randomUUID(), date: oldDay }),
    /Provide a valid displayed day or an explicit check-in date/);

  const backdate = { operationId: crypto.randomUUID(), habitId, quantity: 8, date: oldDay };
  assert.equal((await log(afterMidnight, backdate)).status, 201);
  assert.equal((await log(afterMidnight, backdate)).status, 200);
  const racing = { operationId: crypto.randomUUID(), habitId, date: oldDay };
  const results = await Promise.all([log(afterMidnight, { ...racing, quantity: 20 }),
    log(afterMidnight, { ...racing, quantity: 30 })]);
  assert.deepEqual(results.map(({ status }) => status).sort(), [201, 409]);
  const winner = results[0].status === 201 ? 20_000 : 30_000;
  const { today, logs } = await (await web("/api/dashboard", afterMidnight)).json() as {
    today: string; logs: { credited_on: string; quantity_milli: number }[];
  };
  assert.equal(today, newDay);
  assert.deepEqual(logs.map((row) => [row.credited_on, row.quantity_milli]).sort(), [
    [oldDay, 3_000], [oldDay, 5_000], [oldDay, 8_000], [oldDay, winner], [newDay, 4_000], [newDay, 6_000],
  ].sort());
});

test("Telegram resolves reused habit names on the credited day", async (t) => {
  const db = await testDatabase(t);
  const env = { ...shell, DB: db, TELEGRAM_OWNER_ID: ownerId, TELEGRAM_WEBHOOK_SECRET: webhookSecret };
  const oldDay = "2026-12-06";
  const newDay = "2026-12-07";
  const now = Date.parse("2026-12-07T08:00:00Z");
  const oldMessage = Date.parse("2026-12-06T21:00:00Z");
  await startOwner(db, ownerId, ownerId);
  await saveClockPreferences(db, ownerId, "Asia/Jerusalem", 1, now);
  const habit = { name: "Walk", unit: "minutes", period: "day", target: 20, weekdays: 127 };
  const oldId = await saveHabit(db, ownerId, oldDay, habit);
  await archiveHabit(db, ownerId, oldId, newDay);
  const newId = await saveHabit(db, ownerId, newDay, habit);

  const log = (text: string, id: number, sentAt: number) => telegramWebhook(
    new Request("https://habit.test/telegram/webhook", {
      method: "POST",
      headers: { "X-Telegram-Bot-Api-Secret-Token": webhookSecret },
      body: JSON.stringify(telegramUpdate(text, id, sentAt)),
    }),
    env, now,
  );
  for (const [text, id, sentAt] of [
    ["/log 2 Walk", 1, oldMessage], ["/log 3 Walk @2026-12-06", 2, now], ["/log 4 Walk", 3, now],
  ] as const) {
    assert.match((await (await log(text, id, sentAt)).json() as { text: string }).text, /^✅ Logged/);
  }
  const { results } = await db.prepare(
    "SELECT habit_id, credited_on, quantity_milli FROM habit_logs ORDER BY quantity_milli",
  ).all();
  assert.deepEqual(results, [
    { habit_id: oldId, credited_on: oldDay, quantity_milli: 2_000 },
    { habit_id: oldId, credited_on: oldDay, quantity_milli: 3_000 },
    { habit_id: newId, credited_on: newDay, quantity_milli: 4_000 },
  ]);
});

test("maintenance pauses intake and scheduled work while serving the Mini App", async () => {
  const env = { ...shell, MAINTENANCE_MODE: "true", TELEGRAM_OWNER_ID: ownerId };
  for (const path of ["/api/dashboard", "/telegram/webhook"]) {
    const response = await worker.fetch(new Request("https://habit.test" + path), env);
    assert.equal(response.status, 503);
  }
  assert.equal(await (await worker.fetch(new Request("https://habit.test"), env)).text(), "Mini App");
  await worker.scheduled({ cron: "* * * * *", scheduledTime: Date.now(), noRetry() {} }, env);
});