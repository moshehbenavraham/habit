import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import { progressOn } from "../src/domain/habits.ts";
import { dashboardApi } from "../src/worker/api.ts";
import { archiveHabit, readHabits, saveHabit, startOwner, trackerData } from "../src/worker/data.ts";
import type { Env } from "../src/worker/index.ts";
import { languageConsent, processLanguage, queueLanguage, recoverLanguage, selectHabit } from "../src/worker/language-jobs.ts";
import { saveClockPreferences } from "../src/worker/schedules.ts";
import { telegramWebhook } from "../src/worker/telegram.ts";
import { VOICE_MODEL } from "../src/worker/voice.ts";
import { ownerId, signInitData, telegramUpdate, testDatabase, token, webhookSecret } from "./fixture.ts";

const timezone = "Asia/Jerusalem";
const now = Date.parse("2026-12-09T21:55:00Z");
const day = "2026-12-09";
const voiceText = "I took a five-minute walk";
const typedText = "I walked for 5 minutes";

async function setup(t: TestContext) {
  const db = await testDatabase(t);
  await startOwner(db, ownerId, ownerId, now - 10_000);
  await saveClockPreferences(db, ownerId, timezone, 1, now);
  await languageConsent(db, ownerId, true, true);
  const spec = { name: "🌿", unit: "minutes", period: "day", target: 20, weekdays: 127 };
  const habit = await saveHabit(db, ownerId, "2026-12-03", spec);
  const fallback = await saveHabit(db, ownerId, "2026-12-03", { ...spec, name: "Outdoors" });
  const sent: { text: string; reply_markup?: { inline_keyboard: { text: string; callback_data: string }[][] } }[] = [];
  let calls = 0;
  const env = {
    DB: db, TELEGRAM_OWNER_ID: ownerId, TELEGRAM_BOT_TOKEN: token, TELEGRAM_WEBHOOK_SECRET: webhookSecret,
    AI: { async run(model: string, input: { messages: { content: string }[] }) {
      calls++;
      if (model === VOICE_MODEL) return { text: voiceText };
      const { text, originalDate, yesterday, habits } = JSON.parse(input.messages[1].content);
      const learned = habits.find((entry: { activities: string[] }) => entry.activities.includes("walk"));
      const event = {
        habitId: learned?.id ?? null, date: text.toLowerCase().includes("yesterday") ? yesterday : originalDate,
        quantity: 5, unit: "minutes", activity: text.includes("walked") ? "walked" : "walk", evidence: text,
      };
      return { choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ status: "events", events: [event] }) } }] };
    } },
  } as unknown as Env;
  t.mock.method(globalThis, "fetch", async (input: string, options?: RequestInit) => {
    if (input.endsWith("/getFile")) return Response.json({ ok: true, result: { file_path: "voice/test.oga" } });
    if (input.endsWith("/voice/test.oga")) return new Response("OggS");
    assert.ok(input.endsWith("/sendMessage"));
    sent.push(JSON.parse(String(options?.body)));
    return Response.json({ ok: true, result: { message_id: sent.length } });
  });
  const webhook = (body: unknown, time = now, secret = webhookSecret) => telegramWebhook(
    new Request("https://habit.test/telegram/webhook", {
      method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": secret }, body: JSON.stringify(body),
    }), env, time);
  const text = (id: number, message = typedText, time = now) => webhook(telegramUpdate(message, id, time), time);
  const voice = (id: number) => {
    const update = telegramUpdate("", id, now);
    return webhook({ ...update, message: { ...update.message, voice: { file_id: "valid_ogg", duration: 3 } } });
  };
  const tap = (update_id: number, data: string, time = now, user = ownerId, type = "private") =>
    webhook({ update_id, callback_query: {
      id: String(update_id), data, from: { id: Number(user), is_bot: false },
      message: { chat: { id: Number(ownerId), type } },
    } }, time);
  const dashboard = async () => {
    const response = await dashboardApi(new Request("https://habit.test/api/dashboard", {
      headers: { "X-Telegram-Init-Data": signInitData(now) },
    }), env, "/api/dashboard", now);
    return await response.json() as Awaited<ReturnType<typeof trackerData>>;
  };
  const button = (name: string, remember = false) => {
    const rows = sent.at(-1)?.reply_markup?.inline_keyboard;
    const row = rows?.find(([label]) => label.text === name);
    assert.ok(row, JSON.stringify(rows));
    return row[remember ? 1 : 0].callback_data;
  };
  return { db, env, habit, fallback, spec, text, voice, tap, dashboard, sent, button, calls: () => calls };
}

test("voice choices save once, learn explicitly, then match typed activity for an arbitrary title", async (t) => {
  const fx = await setup(t);
  await fx.voice(10);
  assert.match(fx.sent.at(-1)!.text, /Where should I log 5 minutes/);
  assert.equal((await fx.dashboard()).logs.length, 0);
  const once = fx.button("🌿");
  const other = fx.button("Outdoors");
  const results = await Promise.all([fx.tap(11, once), fx.tap(12, other), fx.text(13, "/clarify 10 🌿")]);
  assert.ok(results.every((r) => r.ok));
  const first = await fx.dashboard();
  assert.equal(first.logs.length, 1);
  assert.equal(first.logs[0].quantity_milli, 5000);
  assert.ok(first.habits.every((habit) => habit.activities?.length === 0));

  await fx.voice(20);
  const remembered = fx.button("🌿", true);
  assert.match(fx.sent.at(-1)!.text, /saves “walk”/);
  const before = fx.calls();
  await fx.tap(21, remembered);
  assert.equal(fx.calls(), before);
  assert.match(fx.sent.at(-1)!.text, /Logged 5 minutes for 🌿.*remember “walk”/);
  assert.deepEqual((await readHabits(fx.db, ownerId)).find(({ id }) => id === fx.habit)?.activities, ["walk"]);
  await fx.tap(21, remembered);
  await fx.text(22);
  assert.match(fx.sent.at(-1)!.text, /Logged 5 minutes for 🌿/);
  const saved = await fx.dashboard();
  assert.equal(saved.logs.length, 3);
  assert.ok(saved.logs.every((log) => log.quantity_milli === 5000 && log.credited_on === day));
  const expectedTotal = (first.logs[0].habit_id === fx.habit ? 5000 : 0) + 10_000;
  assert.equal(progressOn(saved, day, 1).find(({ habit }) => habit.id === fx.habit)?.total, expectedTotal);

  await saveHabit(fx.db, ownerId, day, { ...fx.spec, name: "Clear My Head" }, fx.habit);
  await fx.text(30);
  assert.match(fx.sent.at(-1)!.text, /Logged 5 minutes for Clear My Head/);
  await saveHabit(fx.db, ownerId, day, { ...fx.spec, name: "Outdoors", activities: ["walk"], expectedActivities: [] }, fx.fallback);
  await fx.text(31);
  assert.ok(fx.button("Clear My Head") && fx.button("Outdoors"));
  await saveHabit(fx.db, ownerId, day, { ...fx.spec, name: "Clear My Head", activities: [], expectedActivities: ["walk"] }, fx.habit);
  await fx.text(32);
  assert.match(fx.sent.at(-1)!.text, /Logged 5 minutes for Outdoors/);
});

test("stale, invalid and competing habit choices cannot save or learn twice", async (t) => {
  const fx = await setup(t);
  await fx.voice(10);
  const action = fx.button("🌿", true);
  assert.deepEqual(await (await fx.tap(11, action, now, "22")).json(), { ok: true });
  assert.deepEqual(await (await fx.tap(12, action, now, ownerId, "group")).json(), { ok: true });
  assert.match((await (await fx.tap(13, "habit:10:9:1")).json() as { text: string }).text, /invalid/);
  assert.match((await (await fx.tap(14, action, now + 30 * 60_000)).json() as { text: string }).text, /closed/);
  await languageConsent(fx.db, ownerId, true, false);
  await fx.tap(15, action);
  assert.equal((await fx.dashboard()).logs.length, 0);

  await fx.text(20, "Yesterday I walked 5 minutes", now);
  const historical = fx.button("🌿", true);
  // Simulate a disconnect after claiming the choice, before the check-in transaction runs.
  const afterMidnight = now + 10 * 60_000;
  assert.equal(await selectHabit(fx.db, ownerId, "20", "21",
    { index: Number(historical.split(":")[2]), remember: true }, afterMidnight, afterMidnight), "accepted");
  await archiveHabit(fx.db, ownerId, fx.habit, day);
  const before = fx.calls();
  assert.equal(await recoverLanguage(fx.env, afterMidnight), true);
  assert.equal(fx.calls(), before);
  assert.match(fx.sent.at(-1)!.text, /Logged 5 minutes for 🌿 on 2026-12-08.*could not be saved/);
  assert.deepEqual((await readHabits(fx.db, ownerId)).find(({ id }) => id === fx.habit)?.activities, []);
  await fx.tap(22, historical);
  assert.equal((await fx.dashboard()).logs.length, 1);
  assert.equal((await fx.dashboard()).logs[0].credited_on, "2026-12-08");

  await fx.text(30);
  const deleted = fx.button("Outdoors", true);
  const deletion = await dashboardApi(new Request("https://habit.test/api/data", {
    method: "DELETE", headers: { "X-Telegram-Init-Data": signInitData(now) },
    body: JSON.stringify({ confirmation: "DELETE" }),
  }), fx.env, "/api/data", now);
  assert.equal(deletion.status, 200);
  await fx.tap(31, deleted);
  assert.equal((await trackerData(fx.db, ownerId)).logs.length, 0);
  assert.deepEqual(await readHabits(fx.db, ownerId), []);
});

test("a choice prompt survives a catalog read failure before delivery", async (t) => {
  const fx = await setup(t);
  const updateId = "60";
  assert.equal(await queueLanguage(fx.db, ownerId, updateId, typedText, timezone, now, now), true);
  let catalogReads = 0;
  const db = {
    prepare(sql: string) {
      if (/\bFROM\s+habits\b/i.test(sql) && ++catalogReads === 2) {
        throw new Error("Synthetic catalog read failure");
      }
      return fx.db.prepare(sql);
    },
    batch: fx.db.batch.bind(fx.db),
  } as unknown as D1Database;
  await assert.rejects(processLanguage({ ...fx.env, DB: db }, ownerId, updateId, now), /Synthetic catalog read failure/);
  assert.equal(fx.sent.length, 0);
  const stored = await fx.db.prepare("SELECT interpretation, choice FROM language_jobs WHERE update_id = ?")
    .bind(updateId).first();
  assert.ok(stored?.interpretation && stored.choice);
  const calls = fx.calls();
  assert.equal(await recoverLanguage(fx.env, now + 60_000), true);
  assert.equal(fx.calls(), calls);
  assert.ok(fx.button("Outdoors"));
});

test("migration 0009 keeps a pending confirmation from 0008 recoverable", async (t) => {
  const db = await testDatabase(t, async (legacy, filename) => {
    if (filename !== "0008_habit_activities.sql") return;
    await startOwner(legacy, ownerId, ownerId, now - 1000);
    await saveClockPreferences(legacy, ownerId, timezone, 1, now);
    await legacy.prepare("UPDATE owners SET ai_logging = 1 WHERE id = ?").bind(ownerId).run();
    const habitId = await saveHabit(legacy, ownerId, day, {
      name: "Outdoors", unit: "minutes", period: "day", target: 5, weekdays: 127, activities: ["Walk"],
    });
    await legacy.prepare(`
      INSERT INTO language_jobs (owner_id, update_id, original_at, timezone, state, available_at, expires_at, interpretation)
      VALUES (?, '71', ?, ?, 'accepted', ?, ?, ?)
    `).bind(ownerId, now, timezone, now, now + 60_000, JSON.stringify([
      { habitId, quantityMilli: 5000, date: day, timezone, occurredAt: now },
    ])).run();
  });
  const before = await db.prepare("SELECT choice FROM language_jobs WHERE update_id = '71'").first();
  assert.deepEqual(before, { choice: null });
  const messages: string[] = [];
  const env = { DB: db, TELEGRAM_OWNER_ID: ownerId, TELEGRAM_BOT_TOKEN: token } as Env;
  const deliver = async (_token: string, _chat: string, message: string) => {
    messages.push(message);
    return { status: "sent" as const, messageId: 1 };
  };
  assert.equal(await recoverLanguage(env, now, deliver), true);
  assert.equal(await recoverLanguage(env, now, deliver), false);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /Logged 5 minutes for Outdoors/);
  const { habits, logs } = await trackerData(db, ownerId);
  assert.deepEqual(habits[0].activities, ["Walk"]);
  assert.equal(logs[0].quantity_milli, 5000);
  assert.equal(logs[0].credited_on, day);
});
