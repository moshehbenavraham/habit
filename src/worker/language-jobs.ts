import { record } from "./http.ts";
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
    UPDATE language_jobs SET answer = ?, answer_id = ?, attempts = 0, state = 'pending', available_at = ?,
      interpretation = NULL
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

async function deliverClarification(
  db: D1Database, job: Job, now: number, notify: (message: string) => ReturnType<typeof sendTelegram>,
) {
  if (!job.interpretation) return;
  const question = record(JSON.parse(job.interpretation))?.question;
  if (typeof question !== "string") return;
  const claimed = await db.prepare(`
    UPDATE language_jobs SET interpretation = NULL, available_at = expires_at, attempts = attempts + 1
    WHERE owner_id = ? AND update_id = ? AND state = 'clarify' AND available_at = ? AND interpretation IS NOT NULL
      AND EXISTS (SELECT 1 FROM owners WHERE id = ? AND ai_logging = 1)
  `).bind(job.owner_id, job.update_id, job.available_at, job.owner_id).run();
  if (claimed.meta.changes !== 1) return;

  const started = Date.now();
  const delivery = await notify(`${question}\nReply with /clarify ${job.update_id} followed by your answer.\n${MANUAL}`);
  if (job.attempts + 1 >= MAX_TRIES || (delivery.status !== "limited" && delivery.status !== "failed")) return;
  const delay = delivery.status === "limited" ? delivery.retryAfter * 1000 : 60_000;
  const retryAt = now + Math.max(0, Date.now() - started) + delay;
  await db.prepare(`
    UPDATE language_jobs SET interpretation = ?, available_at = ?
    WHERE owner_id = ? AND update_id = ? AND state = 'clarify' AND available_at = expires_at AND expires_at > ?
  `).bind(job.interpretation, retryAt, job.owner_id, job.update_id, retryAt).run();
}

export async function processLanguage(
  env: Env, ownerId: string, updateId: string, now: number, deliver = sendTelegram,
) {
  const { DB: db } = env;
  const started = Date.now();
  let job = await db.prepare(`
    SELECT * FROM language_jobs WHERE owner_id = ? AND update_id = ? AND expires_at > ?
      AND (state = 'accepted' OR (state = 'clarify' AND interpretation IS NOT NULL AND available_at <= ?))
  `).bind(ownerId, updateId, now, now).first<Job>();
  const owner = await readOwner(db, ownerId);
  if (!owner?.ai_logging || !owner.chat_id || !env.TELEGRAM_BOT_TOKEN) return;
  const token = env.TELEGRAM_BOT_TOKEN;
  const chatId = owner.chat_id;
  const notify = (message: string) => deliver(token, chatId, message);
  if (job?.state === "clarify") return deliverClarification(db, job, now, notify);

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
    if (!job.text) {
      if (await closeJob(db, job)) await notify(`No text could be read from the entry. ${MANUAL}`);
      return;
    }

    const { habits } = await trackerData(db, ownerId);
    const live = await db.prepare(`
      SELECT 1 FROM language_jobs j JOIN owners o ON o.id = j.owner_id
      WHERE j.owner_id = ? AND j.update_id = ? AND j.state = 'working' AND j.available_at = ? AND o.ai_logging = 1
    `).bind(ownerId, updateId, job.available_at).first();
    if (!live) return;
    const begin = Date.now();
    let result;
    try {
      const controller = new AbortController();
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        result = await Promise.race([
          interpretLog(env.AI, { ...job, text: job.text }, habits, now, controller.signal),
          new Promise<never>((_, reject) => {
            timeout = setTimeout(() => {
              const error = new Error("model_timeout");
              controller.abort(error);
              reject(error);
            }, 20_000);
          }),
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
      const pending = await db.prepare(`
        UPDATE language_jobs SET state = 'clarify', interpretation = ?, available_at = ?, attempts = 0
        WHERE owner_id = ? AND update_id = ? AND state = 'working' AND available_at = ? AND expires_at > ?
        RETURNING *
      `).bind(JSON.stringify({ question: result.question }), now, ownerId, updateId, job.available_at, now).first<Job>();
      if (pending) await deliverClarification(db, pending, now + Math.max(0, Date.now() - started), notify);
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

export async function recoverLanguage(env: Env, now: number, deliver = sendTelegram) {
  const ownerId = env.TELEGRAM_OWNER_ID;
  if (!ownerId) return;
  await env.DB.prepare(`
    UPDATE language_jobs SET state = 'finished', text = NULL, answer = NULL, interpretation = NULL
    WHERE owner_id = ? AND state <> 'finished' AND expires_at <= ?
  `).bind(ownerId, now).run();
  const { results } = await env.DB.prepare(`
    SELECT update_id FROM language_jobs WHERE owner_id = ? AND state <> 'finished'
      AND (state <> 'clarify' OR interpretation IS NOT NULL)
      AND available_at <= ? ORDER BY available_at LIMIT 2
  `).bind(ownerId, now).all<{ update_id: string }>();
  const outcomes = await Promise.allSettled(results.map(({ update_id }) => processLanguage(env, ownerId, update_id, now, deliver)));
  for (const outcome of outcomes) {
    if (outcome.status === "rejected") console.error("language_job_failed");
  }
}
