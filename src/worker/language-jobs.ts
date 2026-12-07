import { withDeadline } from "./ai-timeout.ts";
import { sendTelegram } from "./bot-api.ts";
import { transcribeVoice } from "./voice.ts";
import { InputError, readHabits, readOwner, writeSubmission } from "./data.ts";
import type { LogEvent } from "./data.ts";
import type { Env } from "./index.ts";
import { INPUT_LIMIT, interpretLog } from "./language-model.ts";

const RETENTION_MS = 30 * 60_000;
const LEASE_MS = 90_000;
const MAX_TRIES = 2;
const MANUAL = "Use /log 12 Walk or the Tracker to enter the check-in manually.";

interface Job {
  update_id: string;
  owner_id: string;
  state: "pending" | "working" | "clarify" | "accepted" | "finished";
  text: string | null;
  voice_file_id: string | null;
  uses_voice: 0 | 1;
  answer: string | null;
  answer_id: string | null;
  original_at: number;
  timezone: string;
  attempts: number;
  available_at: number;
  interpretation: string | null;
}

export async function languageConsent(db: D1Database, ownerId: string, enabled: unknown, voice: unknown = false) {
  if (typeof enabled !== "boolean" || typeof voice !== "boolean") throw new InputError("Choose whether to enable text and voice AI logging.");
  const voiceEnabled = enabled && voice;
  await db.batch([
    db.prepare("UPDATE owners SET ai_logging = ?, ai_voice = ? WHERE id = ?").bind(Number(enabled), Number(voiceEnabled), ownerId),
    db.prepare(`
      UPDATE language_jobs SET state = 'finished', text = NULL, answer = NULL, voice_file_id = NULL, interpretation = NULL
      WHERE owner_id = ? AND state <> 'finished' AND (? = 0 OR (uses_voice = 1 AND ? = 0))
    `).bind(ownerId, Number(enabled), Number(voiceEnabled)),
  ]);
}

export async function queueLanguage(
  db: D1Database, ownerId: string, updateId: string, text: string | null, timezone: string,
  originalAt: number, now: number, voiceId: string | null = null,
) {
  if (text && text.length > INPUT_LIMIT) throw new InputError(`Limit text entries to ${INPUT_LIMIT} characters.`);
  const result = await db.prepare(`
    INSERT INTO language_jobs
      (owner_id, update_id, original_at, timezone, text, voice_file_id, uses_voice, state, available_at, expires_at)
    SELECT ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ? FROM owners
    WHERE id = ? AND ai_logging = 1 AND (? = 0 OR ai_voice = 1)
    ON CONFLICT (owner_id, update_id) DO NOTHING
  `).bind(ownerId, updateId, originalAt, timezone, text, voiceId, Number(!!voiceId),
    now, now + RETENTION_MS, ownerId, Number(!!voiceId)).run();
  return result.meta.changes === 1;
}

export async function answerLanguage(
  db: D1Database, ownerId: string, updateId: string, answerId: string, answer: string, now: number,
) {
  if (!answer || answer.length > INPUT_LIMIT) throw new InputError("Send a short reply with the amount and its unit.");
  const result = await db.prepare(`
    UPDATE language_jobs SET answer = ?, answer_id = ?, attempts = 0, state = 'pending', available_at = ?
    WHERE owner_id = ? AND update_id = ? AND state = 'clarify' AND answer_id IS NULL AND expires_at > ?
      AND EXISTS (SELECT 1 FROM owners WHERE id = ? AND ai_logging = 1)
      AND NOT EXISTS (SELECT 1 FROM language_jobs WHERE owner_id = ? AND answer_id = ?)
  `).bind(answer, answerId, now, ownerId, updateId, now, ownerId, ownerId, answerId).run();
  return result.meta.changes === 1;
}

async function closeJob(db: D1Database, job: Job) {
  const result = await db.prepare(`
    UPDATE language_jobs SET state = 'finished', text = NULL, answer = NULL, voice_file_id = NULL, interpretation = NULL
    WHERE owner_id = ? AND update_id = ? AND state = ? AND available_at = ?
  `).bind(job.owner_id, job.update_id, job.state, job.available_at).run();
  return result.meta.changes === 1;
}

export async function processLanguage(
  env: Env, ownerId: string, updateId: string, now: number, deliver = sendTelegram, readVoice = transcribeVoice,
) {
  const { DB: db } = env;
  let job = await db.prepare(`
    SELECT * FROM language_jobs WHERE owner_id = ? AND update_id = ? AND state = 'accepted' AND expires_at > ?
  `).bind(ownerId, updateId, now).first<Job>();
  const owner = await readOwner(db, ownerId);
  if (!owner?.ai_logging || !owner.chat_id || !env.TELEGRAM_BOT_TOKEN) return;
  const token = env.TELEGRAM_BOT_TOKEN;
  const chatId = owner.chat_id;
  const notify = (message: string) => deliver(token, chatId, message);

  if (!job) {
    job = await db.prepare(`
      UPDATE language_jobs SET state = 'working', attempts = attempts + 1, available_at = ?
      WHERE owner_id = ? AND update_id = ? AND state IN ('pending', 'working') AND available_at <= ?
        AND attempts < ? AND expires_at > ?
        AND EXISTS (SELECT 1 FROM owners WHERE id = ? AND ai_logging = 1)
      RETURNING *
    `).bind(now + LEASE_MS, ownerId, updateId, now, MAX_TRIES, now, ownerId).first<Job>();
    if (!job) {
      const expired = await db.prepare(`
        SELECT * FROM language_jobs WHERE owner_id = ? AND update_id = ? AND state = 'working'
          AND available_at <= ? AND attempts >= ? AND expires_at > ?
      `).bind(ownerId, updateId, now, MAX_TRIES, now).first<Job>();
      if (expired && await closeJob(db, expired)) await notify(`AI logging was interrupted. ${MANUAL}`);
      return;
    }
    const habits = await readHabits(db, ownerId);
    const lease = job.available_at;
    const hasConsent = async () => !!await db.prepare(`
      SELECT 1 FROM language_jobs j JOIN owners o ON o.id = j.owner_id
      WHERE j.owner_id = ? AND j.update_id = ? AND j.state = 'working' AND j.available_at = ?
        AND o.ai_logging = 1 AND (j.uses_voice = 0 OR o.ai_voice = 1)
    `).bind(ownerId, updateId, lease).first();
    if (!await hasConsent()) return;
    const begin = Date.now();
    let result;
    try {
      let text = job.text;
      if (!text && job.voice_file_id) {
        text = await withDeadline(readVoice(env.AI, token, job.voice_file_id, hasConsent), 16_000);
        const persisted = await db.prepare(`
          UPDATE language_jobs SET text = ?, voice_file_id = NULL
          WHERE owner_id = ? AND update_id = ? AND state = 'working' AND available_at = ?
        `).bind(text, ownerId, updateId, job.available_at).run();
        if (persisted.meta.changes !== 1) return;
      }
      if (!text) throw new InputError("No text could be read from the entry.");
      if (!await hasConsent()) return;
      result = await withDeadline(interpretLog(env.AI, { ...job, text }, habits, now), 16_000);
    } catch (error) {
      if (error instanceof InputError) {
        if (await closeJob(db, job)) await notify(`${error.message} ${MANUAL}`);
        return;
      }
      console.log("language_unavailable", Date.now() - begin);
      if (job.attempts >= MAX_TRIES) {
        if (await closeJob(db, job)) await notify(`AI logging is temporarily unavailable. ${MANUAL}`);
      } else {
        await db.prepare(`
          UPDATE language_jobs SET state = 'pending', available_at = ?
          WHERE owner_id = ? AND update_id = ? AND state = 'working' AND available_at = ?
        `).bind(now + 60_000, ownerId, updateId, job.available_at).run();
      }
      return;
    }
    console.log(`language_${result.status}`, Date.now() - begin);
    if (result.status === "none" || (result.status === "clarify" && job.answer_id)) {
      if (await closeJob(db, job)) await notify(result.status === "none"
        ? "I found no completed habit in that message."
        : `I still need a clear amount and habit. ${MANUAL}`);
      return;
    }
    if (result.status === "clarify") {
      const changed = await db.prepare(`
        UPDATE language_jobs SET state = 'clarify'
        WHERE owner_id = ? AND update_id = ? AND state = 'working' AND available_at = ?
      `).bind(ownerId, updateId, job.available_at).run();
      if (changed.meta.changes === 1) {
        const delivery = await notify(`${result.question}\nReply with /clarify ${updateId} followed by your answer.\n${MANUAL}`);
        if ((delivery.status === "limited" || delivery.status === "failed") && job.attempts < MAX_TRIES) {
          const retry = now + (Date.now() - begin) + (delivery.status === "limited" ? delivery.retryAfter * 1000 : 60_000);
          await db.prepare(`
            UPDATE language_jobs SET state = 'pending', available_at = ?
            WHERE owner_id = ? AND update_id = ? AND state = 'clarify' AND available_at = ? AND expires_at > ?
          `).bind(retry, ownerId, updateId, job.available_at, retry).run();
        }
      }
      return;
    }

    job = await db.prepare(`
      UPDATE language_jobs SET state = 'accepted', interpretation = ?, text = NULL, answer = NULL, available_at = ?
      WHERE owner_id = ? AND update_id = ? AND state = 'working' AND available_at = ?
        AND EXISTS (SELECT 1 FROM owners WHERE id = ? AND ai_logging = 1)
      RETURNING *
    `).bind(JSON.stringify(result.events), now, ownerId, updateId, job.available_at, ownerId).first<Job>();
  }
  if (!job?.interpretation) return;

  const events = JSON.parse(job.interpretation) as LogEvent[];
  try {
    await writeSubmission(db, ownerId, "telegram", updateId, events, now, true);
    if (await closeJob(db, job)) {
      await notify(`Logged ${events.length} habit ${events.length === 1 ? "entry" : "entries"}. Open the Tracker to review or correct them.`);
    }
  } catch (error) {
    if (!(error instanceof InputError)) throw error;
    if (await closeJob(db, job)) await notify(`That entry could not be saved. ${MANUAL}`);
  }
}

export async function recoverLanguage(env: Env, now: number) {
  const ownerId = env.TELEGRAM_OWNER_ID;
  if (!ownerId) return;
  const [expired, ready] = await env.DB.batch<{ update_id: string }>([
    env.DB.prepare(`
      UPDATE language_jobs SET state = 'finished', text = NULL, answer = NULL, voice_file_id = NULL, interpretation = NULL
      WHERE owner_id = ? AND state <> 'finished' AND expires_at <= ?
    `).bind(ownerId, now),
    env.DB.prepare(`
      SELECT update_id FROM language_jobs WHERE owner_id = ? AND state IN ('pending', 'working', 'accepted')
        AND available_at <= ? ORDER BY available_at LIMIT 1
    `).bind(ownerId, now),
  ]);
  if (expired.meta.changes) console.log("language_receipts_expired", expired.meta.changes);
  await Promise.all(ready.results.map(({ update_id }) => processLanguage(env, ownerId, update_id, now)));
}
