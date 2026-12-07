import assert from "node:assert/strict";
import test from "node:test";
import { readOwner, saveHabit, startOwner, trackerData } from "../src/worker/data.ts";
import type { Env } from "../src/worker/index.ts";
import { languageConsent, processLanguage, queueLanguage } from "../src/worker/language-jobs.ts";
import { saveClockPreferences } from "../src/worker/schedules.ts";
import { transcribeVoice, VOICE_MODEL, voiceFileId } from "../src/worker/voice.ts";
import { ownerId, testDatabase, token } from "./fixture.ts";

const now = Date.parse("2026-12-07T16:00:00Z");
const timezone = "Asia/Jerusalem";

test("bounded voice download checks consent before uploading and rejects oversized notes", async () => {
  assert.throws(() => voiceFileId({ file_id: "voice-1", duration: 31, file_size: 32 }), /30 seconds/);
  assert.throws(() => voiceFileId({ file_id: "voice-1", duration: 7, file_size: 300_000 }), /256 KiB/);
  let inference = 0;
  const ai = { run: async (_model: string, params: { audio: string }) => {
    inference++;
    assert.equal(params.audio, "T2dnUw==");
    return { text: "Yesterday I walked twenty minutes." };
  } } as unknown as Ai;
  const download: typeof fetch = async (url) => String(url).endsWith("/getFile")
    ? Response.json({ ok: true, result: { file_path: "voice/sample.oga", file_size: 4 } })
    : new Response("OggS");
  await assert.rejects(transcribeVoice(ai, token, "voice-1", async () => false, download), /AI logging is off/);
  assert.equal(inference, 0);
  assert.equal(await transcribeVoice(ai, token, "voice-1", async () => true, download),
    "Yesterday I walked twenty minutes.");
  assert.equal(inference, 1);
});

test("a voice receipt records the same event as typed input and purges its audio reference and transcript", async (t) => {
  const db = await testDatabase(t);
  await startOwner(db, ownerId, ownerId);
  await saveClockPreferences(db, ownerId, timezone, 1, now);
  const walk = await saveHabit(db, ownerId, "2026-12-01", {
    name: "Walk", unit: "minutes", target: 20, period: "day", weekdays: 127,
  });
  await languageConsent(db, ownerId, true);
  assert.equal(await queueLanguage(db, ownerId, "70", null, timezone, now, now, "voice-1"), false);
  await languageConsent(db, ownerId, true, true);
  assert.equal(await queueLanguage(db, ownerId, "70", null, timezone, now, now, "voice-1"), true);
  assert.equal(await queueLanguage(db, ownerId, "70", null, timezone, now, now, "voice-1"), false);

  let voiceCalls = 0;
  const env = { DB: db, TELEGRAM_OWNER_ID: ownerId, TELEGRAM_BOT_TOKEN: token, AI: {
    run: async (model: string, input: { messages?: { content: string }[]; audio?: string }) => {
      if (model === VOICE_MODEL) {
        voiceCalls++;
        assert.equal(input.audio, "T2dnUw==");
        return { text: "Yesterday I walked twenty minutes." };
      }
      const details = JSON.parse(input.messages![1].content);
      assert.equal(details.text, "Yesterday I walked twenty minutes.");
      return { choices: [{ finish_reason: "stop", message: { content: JSON.stringify({
        status: "events", events: [{ habitId: walk, unit: "minutes", quantity: 20, date: "2026-12-06",
          evidence: "walked twenty minutes" }],
      }) } }] };
    },
  } } as unknown as Env;
  const deliver = async () => ({ status: "sent" as const, messageId: 15 });
  const transport: typeof fetch = async (url) => String(url).endsWith("getFile")
    ? Response.json({ ok: true, result: { file_path: "voice/sample.oga" } })
    : new Response("OggS");
  const readVoice: typeof transcribeVoice = (ai, key, fileId, consent) => transcribeVoice(ai, key, fileId, consent, transport);
  await processLanguage(env, ownerId, "70", now, deliver, readVoice);
  await queueLanguage(db, ownerId, "71", "Yesterday I walked twenty minutes.", timezone, now, now);
  await processLanguage(env, ownerId, "71", now, deliver, readVoice);
  assert.equal(voiceCalls, 1);
  const { logs } = await trackerData(db, ownerId);
  assert.equal(logs.length, 2);
  assert.ok(logs.every((log) => log.habit_id === walk && log.quantity_milli === 20_000 && log.credited_on === "2026-12-06"));
  const entry = await db.prepare(
    "SELECT text, voice_file_id, answer, interpretation FROM language_jobs WHERE owner_id = ? AND update_id = '70'",
  ).bind(ownerId).first();
  assert.deepEqual(entry, { text: null, voice_file_id: null, answer: null, interpretation: null });

  await queueLanguage(db, ownerId, "72", null, timezone, now, now, "voice-2");
  await languageConsent(db, ownerId, true, false);
  assert.equal((await readOwner(db, ownerId))?.ai_logging, 1);
  await processLanguage(env, ownerId, "72", now, deliver, readVoice);
  assert.equal(voiceCalls, 1);
});
