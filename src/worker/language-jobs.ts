import { sendTelegram } from "./bot-api.ts";
import { InputError, readOwner, trackerData, writeSubmission } from "./data.ts";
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
  answer: string | null;
  answer_id: string | null;
  original_at: number;
  timezone: string;
  attempts: number;
  available_at: number;
  interpretation: string | null;
}

export async function languageConsent(db: D1Database, ownerId: string, enabled: unknown) {
  if (typeof enabled !== "boolean") throw new InputError("Choose whether to enable AI logging.");
  await db.batch([
    db.prepare("UPDATE owners SET ai_logging = ? WHERE id = ?").bind(Number(enabled), ownerId),
    db.prepare(`
      UPDATE language_jobs SET state = 'finished', text = NULL, answer = NULL, interpretation = NULL
      WHERE owner_id = ? AND state <> 'finished' AND ? = 0
    `).bind(ownerId, Number(enabled)),
  ]);
}

export async function queueLanguage(
  db: D1Database, ownerId: string, updateId: string, text: string, timezone: string,
  originalAt: number, now: number,
) {
  if (text.length > INPUT_LIMIT) throw new InputError(`Limit text entries to ${INPUT_LIMIT} characters.`);
  const result = await db.prepare(`
    INSERT INTO language_jobs (owner_id, update_id, original_at, timezone, text, state, available_at, expires_at)
    SELECT ?, ?, ?, ?, ?, 'pending', ?, ? FROM owners WHERE id = ? AND ai_logging = 1
    ON CONFLICT (owner_id, update_id) DO NOTHING
  `).bind(ownerId, updateId, originalAt, timezone, text, now, now + RETENTION_MS, ownerId).run();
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
    UPDATE language_jobs SET state = 'finished', text = NULL, answer = NULL, interpretation = NULL
    WHERE owner_id = ? AND update_id = ? AND state = ? AND available_at = ?
  `).bind(job.owner_id, job.update_id, job.state, job.available_at).run();
  return result.meta.changes === 1;
}

export async function processLanguage(
  env: Env, ownerId: string, updateId: string, now: number, deliver = sendTelegram,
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
    if (!job.text) return;

    const { habits } = await trackerData(db, ownerId);
    if (!(await readOwner(db, ownerId))?.ai_logging) return;
    const begin = Date.now();
    let result;
    try {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        result = await Promise.race([
          interpretLog(env.AI, { ...job, text: job.text }, habits, now),
          new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error("model_timeout")), 20_000); }),
        ]);
      } finally {
        clearTimeout(timeout);
      }
    } catch {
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
        await notify(`${result.question}\nReply with /clarify ${updateId} followed by your answer.\n${MANUAL}`);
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
  await env.DB.prepare(`
    UPDATE language_jobs SET state = 'finished', text = NULL, answer = NULL, interpretation = NULL
    WHERE owner_id = ? AND state <> 'finished' AND expires_at <= ?
  `).bind(ownerId, now).run();
  const { results } = await env.DB.prepare(`
    SELECT update_id FROM language_jobs WHERE owner_id = ? AND state IN ('pending', 'working', 'accepted')
      AND available_at <= ? ORDER BY available_at LIMIT 2
  `).bind(ownerId, now).all<{ update_id: string }>();
  await Promise.all(results.map(({ update_id }) => processLanguage(env, ownerId, update_id, now)));
}
