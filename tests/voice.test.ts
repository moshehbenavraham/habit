import assert from "node:assert/strict";
import test from "node:test";
import { withDeadline } from "../src/worker/ai-timeout.ts";
import { readOwner, saveHabit, startOwner, trackerData } from "../src/worker/data.ts";
import type { Env } from "../src/worker/index.ts";
import { languageConsent, processLanguage, queueLanguage } from "../src/worker/language-jobs.ts";
import { telegramWebhook } from "../src/worker/telegram.ts";
import { saveClockPreferences } from "../src/worker/schedules.ts";
import { transcribeVoice, VOICE_MODEL, voiceFileId } from "../src/worker/voice.ts";
import { ownerId, telegramUpdate, testDatabase, token, webhookSecret } from "./fixture.ts";

const now = Date.parse("2026-12-07T16:00:00Z");
const timezone = "Asia/Jerusalem";

test("bounded voice download checks consent before uploading and rejects oversized notes", async () => {
  assert.throws(() => voiceFileId({ file_id: "voice-1", duration: 31, file_size: 32 }), /30 seconds/);
  assert.throws(() => voiceFileId({ file_id: "voice-1", duration: 7, file_size: 300_000 }), /256 KiB/);
  let inference = 0;
  const ai = { run: async (_model: string, params: { audio: string }, options?: { signal: AbortSignal }) => {
    assert.ok(options?.signal instanceof AbortSignal);
    inference++;
    assert.equal(params.audio, "T2dnUw==");
    return { text: "Yesterday I walked twenty minutes." };
  } } as unknown as Ai;
  const download: typeof fetch = async (url) => String(url).endsWith("/getFile")
    ? Response.json({ ok: true, result: { file_path: "voice/sample.oga", file_size: 4 } })
    : new Response("OggS");
  await assert.rejects(transcribeVoice(ai, token, "voice-1", async () => false, download), /AI logging is off/);
  assert.equal(inference, 0);
  const oversized: typeof fetch = async (url) => String(url).endsWith("/getFile")
    ? Response.json({ ok: true, result: { file_path: "voice/sample.oga", file_size: 4 } })
    : new Response(new Uint8Array(256 * 1024 + 1));
  await assert.rejects(transcribeVoice(ai, token, "voice-1", async () => true, oversized), /256 KiB/);
  assert.equal(inference, 0);
  assert.equal(await transcribeVoice(ai, token, "voice-1", async () => true, download),
    "Yesterday I walked twenty minutes.");
  assert.equal(inference, 1);
  let signal: AbortSignal | undefined;
  await assert.rejects(withDeadline((pendingSignal) => {
    signal = pendingSignal;
    return new Promise<never>(() => {});
  }, 1), /model_timeout/);
  assert.equal(signal?.aborted, true);
});

test("a voice receipt records the same event as typed input and purges its audio reference and transcript", async (t) => {
  const db = await testDatabase(t);
  await startOwner(db, ownerId, ownerId);
  await saveClockPreferences(db, ownerId, timezone, 1, now);
  const walk = await saveHabit(db, ownerId, "2026-12-01", {
    name: "Daily Walk", unit: "minutes", target: 5, period: "day", weekdays: 127,
  });
  await languageConsent(db, ownerId, true);
  assert.equal(await queueLanguage(db, ownerId, "70", null, timezone, now, now, "voice-1"), false);
  await languageConsent(db, ownerId, true, true);
  await languageConsent(db, ownerId, true);
  assert.equal((await readOwner(db, ownerId))?.ai_voice, 1);
  assert.equal(await queueLanguage(db, ownerId, "70", null, timezone, now, now, "voice-1"), true);
  assert.equal(await queueLanguage(db, ownerId, "70", null, timezone, now, now, "voice-1"), false);

  const reading = await saveHabit(db, ownerId, "2026-12-01", {
    name: "Read", unit: "minutes", period: "day", target: 20, weekdays: 126,
  });
  let extraHabit: string | undefined;
  let voiceCalls = 0;
  let transcript = "Yesterday I took a five-minute walk.";
  let evidence = ["I took a five-minute walk"];
  let quantity = 5;
  const env = { DB: db, TELEGRAM_OWNER_ID: ownerId, TELEGRAM_BOT_TOKEN: token, AI: {
    run: async (model: string, input: { messages?: { content: string }[]; audio?: string }, options?: { signal: AbortSignal }) => {
      assert.ok(options?.signal instanceof AbortSignal);
      if (model === VOICE_MODEL) {
        voiceCalls++;
        assert.equal(input.audio, "T2dnUw==");
        return { text: transcript };
      }
      const details = JSON.parse(input.messages![1].content);
      assert.equal(details.text, transcript);
      return { choices: [{ finish_reason: "stop", message: { content: JSON.stringify({
        status: "events", events: evidence.map((clause, index) => ({
          habitId: index === 1 && extraHabit ? extraHabit : walk, unit: "minutes", quantity, date: "2026-12-06", evidence: clause,
        })),
      }) } }] };
    },
  } } as unknown as Env;
  const messages: string[] = [];
  const deliver = async (_token: string, _chat: string, text: string) => {
    messages.push(text);
    return { status: "sent" as const, messageId: messages.length };
  };
  const transport: typeof fetch = async (url) => String(url).endsWith("getFile")
    ? Response.json({ ok: true, result: { file_path: "voice/sample.oga" } })
    : new Response("OggS");
  const readVoice: typeof transcribeVoice = (ai, key, fileId, consent, _request, signal) =>
    transcribeVoice(ai, key, fileId, consent, transport, signal);
  await processLanguage(env, ownerId, "70", now, deliver, readVoice);
  transcript = "Yesterday I took a 5-minute walk.";
  evidence = ["I took a 5-minute walk"];
  await queueLanguage(db, ownerId, "71", transcript, timezone, now, now);
  await processLanguage(env, ownerId, "71", now, deliver, readVoice);
  assert.equal(voiceCalls, 1);
  assert.match(messages[0], /^✅ Logged 5 minutes for Daily Walk/);
  assert.match(messages[0], /🏆 Daily Walk complete for 2026-12-06/);
  assert.match(messages[0], /🎉 You did it!/);
  assert.match(messages[1], /^✅ Logged 5 minutes for Daily Walk/);
  assert.doesNotMatch(messages[1], /🏆|🎉/u);
  const { logs } = await trackerData(db, ownerId);
  assert.equal(logs.length, 2);
  assert.ok(logs.every((log) => log.habit_id === walk && log.quantity_milli === 5000 && log.credited_on === "2026-12-06"));
  const entry = await db.prepare(
    "SELECT text, voice_file_id, answer, interpretation FROM language_jobs WHERE owner_id = ? AND update_id = '70'",
  ).bind(ownerId).first();
  assert.deepEqual(entry, { text: null, voice_file_id: null, answer: null, interpretation: null });

  transcript = "Yesterday I walked twenty minutes.";
  evidence = ["walked twenty minutes", "twenty minutes"];
  quantity = 20;
  await queueLanguage(db, ownerId, "75", transcript, timezone, now, now);
  await queueLanguage(db, ownerId, "76", null, timezone, now, now, "voice-5");
  await processLanguage(env, ownerId, "75", now, deliver, readVoice);
  await processLanguage(env, ownerId, "76", now, deliver, readVoice);
  const { results: duplicates } = await db.prepare(
    "SELECT state FROM language_jobs WHERE owner_id = ? AND update_id IN ('75', '76')",
  ).bind(ownerId).all();
  assert.deepEqual(duplicates, [{ state: "clarify" }, { state: "clarify" }]);
  assert.equal((await trackerData(db, ownerId)).logs.length, 2);

  transcript = "Yesterday I walked a few minutes.";
  evidence = ["walked a few minutes"];
  await queueLanguage(db, ownerId, "73", null, timezone, now, now, "voice-3");
  await processLanguage(env, ownerId, "73", now, deliver, readVoice);
  assert.equal((await trackerData(db, ownerId)).logs.length, 2);
  assert.equal(await db.prepare("SELECT state FROM language_jobs WHERE owner_id = ? AND update_id = '73'")
    .bind(ownerId).first("state"), "clarify");

  transcript = "Yesterday I walked one and a half minutes.";
  evidence = ["walked one and a half minutes"];
  quantity = 1.5;
  await queueLanguage(db, ownerId, "74", null, timezone, now, now, "voice-4");
  await processLanguage(env, ownerId, "74", now, deliver, readVoice);
  assert.ok((await trackerData(db, ownerId)).logs.some((log) => log.quantity_milli === 1500));

  const beforeWrongHabit = (await trackerData(db, ownerId)).logs.length;
  transcript = "Yesterday I walked twenty minutes.";
  evidence = ["walked twenty minutes", "walked twenty minutes"];
  quantity = 20;
  extraHabit = reading;
  await queueLanguage(db, ownerId, "77", transcript, timezone, now, now);
  await queueLanguage(db, ownerId, "78", null, timezone, now, now, "voice-6");
  await processLanguage(env, ownerId, "77", now, deliver, readVoice);
  await processLanguage(env, ownerId, "78", now, deliver, readVoice);
  const { results: unsupported } = await db.prepare(
    "SELECT state FROM language_jobs WHERE owner_id = ? AND update_id IN ('77', '78')",
  ).bind(ownerId).all();
  assert.deepEqual(unsupported, [{ state: "clarify" }, { state: "clarify" }]);
  assert.equal((await trackerData(db, ownerId)).logs.length, beforeWrongHabit);

  await queueLanguage(db, ownerId, "72", null, timezone, now, now, "voice-2");
  await languageConsent(db, ownerId, true, false);
  assert.equal((await readOwner(db, ownerId))?.ai_logging, 1);
  await processLanguage(env, ownerId, "72", now, deliver, readVoice);
  assert.equal(voiceCalls, 5);
});

test("Telegram voice intake rejects oversized audio and queues an owner note only after both opt-ins", async (t) => {
  const db = await testDatabase(t);
  await startOwner(db, ownerId, ownerId);
  await saveClockPreferences(db, ownerId, timezone, 1, now);
  const env = { DB: db, TELEGRAM_OWNER_ID: ownerId, TELEGRAM_WEBHOOK_SECRET: webhookSecret } as Env;
  const note = (updateId: number, duration: number, sender = ownerId) => {
    const update = telegramUpdate("", updateId, now, sender);
    return telegramWebhook(new Request("https://habit.test/telegram/webhook", {
      method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": webhookSecret },
      body: JSON.stringify({ ...update, message: {
        ...update.message, voice: { file_id: "voice-fixture", duration, file_size: 4 },
      } }),
    }), env, now);
  };
  await languageConsent(db, ownerId, true);
  assert.match((await (await note(80, 3)).json() as { text: string }).text, /Enable voice check-ins/);
  await languageConsent(db, ownerId, true, true);
  assert.match((await (await note(81, 31)).json() as { text: string }).text, /30 seconds/);
  assert.deepEqual(await (await note(82, 3, "23")).json(), { ok: true });
  assert.deepEqual(await (await note(83, 3)).json(), { ok: true });
  assert.deepEqual(await (await note(83, 3)).json(), { ok: true });
  const { results } = await db.prepare("SELECT update_id, uses_voice, voice_file_id FROM language_jobs").all();
  assert.deepEqual(results, [{ update_id: "83", uses_voice: 1, voice_file_id: "voice-fixture" }]);
});
