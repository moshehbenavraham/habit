import { localDate } from "../domain/calendar.ts";
import { activeOn } from "../domain/habits.ts";
import { withDeadline } from "./ai-timeout.ts";
import { record } from "./http.ts";
import { sendTelegram } from "./bot-api.ts";
import type { InlineKeyboard } from "./bot-api.ts";
import { checkInMessage } from "./check-in-feedback.ts";
import { transcribeVoice } from "./voice.ts";
import { activityEntry, AFTER_DELETION, InputError, readHabits, readOwner, requireCurrentSession, validateLog, writeSubmission } from "./data.ts";
import type { LogEvent, SelectedActivity } from "./data.ts";
import type { Env } from "./index.ts";
import { INPUT_LIMIT, interpretLog, unitWords } from "./language-model.ts";
import type { HabitChoice } from "./language-model.ts";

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
  choice: string | null;
  expires_at: number;
}

type AcceptedChoice = { event: LogEvent; selected: SelectedActivity };
type Notify = (message: string, keyboard?: InlineKeyboard) => ReturnType<typeof sendTelegram>;

export async function languageConsent(
  db: D1Database, ownerId: string, enabled: unknown, voice?: unknown, issuedAt: number | null = null,
) {
  if (typeof enabled !== "boolean" || (voice !== undefined && typeof voice !== "boolean")) {
    throw new InputError("Choose whether to enable text and voice AI logging.");
  }
  const voiceEnabled = voice === undefined ? null : Number(voice);
  const [saved] = await db.batch([
    db.prepare(`
      UPDATE owners SET ai_logging = ?, ai_voice = CASE WHEN ? = 0 THEN 0 ELSE coalesce(?, ai_voice) END
      WHERE id = ? AND ${AFTER_DELETION}
    `).bind(Number(enabled), Number(enabled), voiceEnabled, ownerId, issuedAt),
    db.prepare(`
      UPDATE language_jobs SET state = 'finished', text = NULL, answer = NULL, voice_file_id = NULL, interpretation = NULL, choice = NULL
      WHERE owner_id = ? AND state <> 'finished' AND (? = 0 OR (uses_voice = 1 AND ? = 0)) AND ${AFTER_DELETION}
    `).bind(ownerId, Number(enabled), voiceEnabled, issuedAt),
  ]);
  if (saved.meta.changes === 0) await requireCurrentSession(db, issuedAt);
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
    WHERE id = ? AND ai_logging = 1 AND (? = 0 OR ai_voice = 1) AND ${AFTER_DELETION}
    ON CONFLICT (owner_id, update_id) DO NOTHING
  `).bind(ownerId, updateId, originalAt, timezone, text, voiceId, Number(!!voiceId),
    now, now + RETENTION_MS, ownerId, Number(!!voiceId), originalAt).run();
  return result.meta.changes === 1;
}

export async function answerLanguage(
  db: D1Database, ownerId: string, updateId: string, answerId: string, answer: string, now: number, sentAt = now,
) {
  if (!answer || answer.length > INPUT_LIMIT) throw new InputError("Send a short reply with the amount and its unit.");
  const result = await db.prepare(`
    UPDATE language_jobs SET answer = ?, answer_id = ?, attempts = 0, state = 'pending', available_at = ?,
      interpretation = NULL
    WHERE owner_id = ? AND update_id = ? AND state = 'clarify' AND choice IS NULL AND answer_id IS NULL AND expires_at > ?
      AND EXISTS (SELECT 1 FROM owners WHERE id = ? AND ai_logging = 1)
      AND NOT EXISTS (SELECT 1 FROM language_jobs WHERE owner_id = ? AND answer_id = ?) AND ${AFTER_DELETION}
  `).bind(answer, answerId, now, ownerId, updateId, now, ownerId, ownerId, answerId, sentAt).run();
  return result.meta.changes === 1;
}

export async function selectHabit(
  db: D1Database, ownerId: string, jobId: string, answerId: string,
  selection: string | { index: number; remember: boolean }, now: number, sentAt: number,
) {
  const job = await db.prepare("SELECT * FROM language_jobs WHERE owner_id = ? AND update_id = ?")
    .bind(ownerId, jobId).first<Job>();
  if (!job || job.state !== "clarify" || job.expires_at <= now) return "closed";
  if (!job.choice) return "no_choice";

  const choice = JSON.parse(job.choice) as HabitChoice;
  const remember = typeof selection !== "string" && selection.remember;
  if (remember && !choice.activity) return "unavailable";
  const options = (await readHabits(db, ownerId)).filter((habit) =>
    activeOn(habit, choice.date) && unitWords(habit.unit.toLowerCase()).includes(choice.unit));
  const matching = typeof selection === "string"
    ? options.filter((habit) => habit.name.toLowerCase() === selection.normalize("NFKC").toLowerCase())
    : options.filter((habit) => habit.id === choice.habitIds[selection.index]);
  if (matching.length !== 1) return "unavailable";
  const [habit] = matching;
  const event = validateLog(options, {
    habitId: habit.id, quantity: choice.quantityMilli / 1000, date: choice.date, timezone: job.timezone,
    occurredAt: choice.date === localDate(job.original_at, job.timezone) ? job.original_at : null,
  }, localDate(now, job.timezone));
  const selected = { unit: habit.unit, activity: remember ? choice.activity : null };
  const accepted: AcceptedChoice = { event, selected };
  const result = await db.prepare(`
    UPDATE language_jobs SET state = 'accepted', interpretation = ?, choice = NULL, text = NULL, answer = NULL,
      answer_id = ?, available_at = ?
    WHERE owner_id = ? AND update_id = ? AND state = 'clarify' AND choice = ? AND expires_at > ?
      AND answer_id IS NULL AND ${AFTER_DELETION}
      AND EXISTS (SELECT 1 FROM owners WHERE id = ? AND ai_logging = 1
        AND (language_jobs.uses_voice = 0 OR ai_voice = 1))
      AND NOT EXISTS (SELECT 1 FROM language_jobs WHERE owner_id = ? AND answer_id = ?)
  `).bind(JSON.stringify(accepted), answerId, now, ownerId, jobId, job.choice, now, sentAt, ownerId, ownerId, answerId).run();
  return result.meta.changes === 1 ? "accepted" : "closed";
}

async function closeJob(db: D1Database, job: Job) {
  const result = await db.prepare(`
    UPDATE language_jobs SET state = 'finished', text = NULL, answer = NULL, voice_file_id = NULL, interpretation = NULL, choice = NULL
    WHERE owner_id = ? AND update_id = ? AND state = ? AND available_at = ?
  `).bind(job.owner_id, job.update_id, job.state, job.available_at).run();
  return result.meta.changes === 1;
}

async function deliverClarification(
  db: D1Database, job: Job, now: number, notify: Notify,
) {
  if (!job.interpretation) return;
  const question = record(JSON.parse(job.interpretation))?.question;
  if (typeof question !== "string") return;
  const started = Date.now();
  let keyboard: InlineKeyboard | undefined;
  let guidance = "Reply with /clarify " + job.update_id + " followed by your answer.";
  if (job.choice) {
    const choice = JSON.parse(job.choice) as HabitChoice;
    const habits = await readHabits(db, job.owner_id);
    keyboard = choice.habitIds.flatMap((id, index) => {
      const habit = habits.find((entry) => entry.id === id && activeOn(entry, choice.date));
      if (!habit) return [];
      const data = "habit:" + job.update_id + ":" + index + ":";
      const row = [{ text: habit.name, callback_data: data + "0" }];
      if (choice.activity) row.push({ text: "Log + remember", callback_data: data + "1" });
      return [row];
    });
    guidance = "Tap a habit to log once." + (choice.activity
      ? " Log + remember also saves “" + choice.activity + "” for that habit." : "") +
      "\nFor another habit, reply with /clarify " + job.update_id + " followed by its full name.";
  }
  const claimed = await db.prepare(`
    UPDATE language_jobs SET interpretation = NULL, available_at = expires_at, attempts = attempts + 1
    WHERE owner_id = ? AND update_id = ? AND state = 'clarify' AND available_at = ? AND interpretation IS NOT NULL
      AND expires_at > ?
      AND EXISTS (SELECT 1 FROM owners WHERE id = ? AND ai_logging = 1
        AND (language_jobs.uses_voice = 0 OR ai_voice = 1))
  `).bind(job.owner_id, job.update_id, job.available_at, now + Math.max(0, Date.now() - started), job.owner_id).run();
  if (claimed.meta.changes !== 1) return;

  const delivery = await notify([question, guidance, MANUAL].join("\n"), keyboard?.length ? keyboard : undefined);
  if (job.attempts + 1 >= MAX_TRIES || (delivery.status !== "limited" && delivery.status !== "failed")) return;
  const delay = delivery.status === "limited" ? delivery.retryAfter * 1000 : 60_000;
  const retryAt = now + Math.max(0, Date.now() - started) + delay;
  await db.prepare(`
    UPDATE language_jobs SET interpretation = ?, available_at = ?
    WHERE owner_id = ? AND update_id = ? AND state = 'clarify' AND available_at = expires_at AND expires_at > ?
  `).bind(job.interpretation, retryAt, job.owner_id, job.update_id, retryAt).run();
}

export async function processLanguage(
  env: Env, ownerId: string, updateId: string, now: number, deliver = sendTelegram, readVoice = transcribeVoice,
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
  const notify: Notify = (message, keyboard) => deliver(token, chatId, message, keyboard);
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
      const voiceFileId = job.voice_file_id;
      if (!text && voiceFileId) {
        text = await withDeadline(
          (signal) => readVoice(env.AI, token, voiceFileId, hasConsent, undefined, signal), 16_000,
        );
        const persisted = await db.prepare(`
          UPDATE language_jobs SET text = ?, voice_file_id = NULL
          WHERE owner_id = ? AND update_id = ? AND state = 'working' AND available_at = ?
        `).bind(text, ownerId, updateId, job.available_at).run();
        if (persisted.meta.changes !== 1) return;
      }
      if (!text) throw new InputError("No text could be read from the entry.");
      if (!await hasConsent()) return;
      const input = { ...job, text };
      result = await withDeadline((signal) => interpretLog(env.AI, input, habits, now, signal), 16_000);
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
      const pending = await db.prepare(`
        UPDATE language_jobs SET state = 'clarify', interpretation = ?, choice = ?, available_at = ?, attempts = 0
        WHERE owner_id = ? AND update_id = ? AND state = 'working' AND available_at = ? AND expires_at > ?
        RETURNING *
      `).bind(JSON.stringify({ question: result.question }), result.choice ? JSON.stringify(result.choice) : null,
        now, ownerId, updateId, job.available_at, now).first<Job>();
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

  const accepted = JSON.parse(job.interpretation) as LogEvent[] | AcceptedChoice;
  const events = Array.isArray(accepted) ? accepted : [accepted.event];
  const selected = Array.isArray(accepted) ? undefined : accepted.selected;
  try {
    const submission = await writeSubmission(db, ownerId, "telegram", updateId, events, now, true, null, selected);
    if (submission) {
      const { habit, milestones } = submission;
      const [first] = events;
      const date = first.date !== localDate(now, first.timezone) ? " on " + first.date : "";
      let message = habit ? "Logged " + first.quantityMilli / 1000 + " " + habit.unit + " for " + habit.name + date + "."
        : "Logged " + events.length + (events.length === 1 ? " habit entry." : " habit entries.");
      if (selected?.activity) {
        const phrase = selected.activity;
        const { key } = activityEntry(phrase);
        const remembered = habit?.archived_on === null &&
          habit.activities.some((activity) => activityEntry(activity).key === key);
        message += remembered ? " I’ll remember “" + phrase + "”." : " The activity phrase could not be saved.";
      }
      await notify(checkInMessage(message + " Open the Tracker to review or correct the entry.", milestones));
    }
  } catch (error) {
    if (!(error instanceof InputError)) throw error;
    if (await closeJob(db, job)) await notify(`That entry could not be saved. ${MANUAL}`);
  }
}

export async function recoverLanguage(env: Env, now: number, deliver = sendTelegram) {
  const ownerId = env.TELEGRAM_OWNER_ID;
  if (!ownerId) return false;
  const [expired, ready] = await env.DB.batch<{ update_id: string }>([
    env.DB.prepare(`
      UPDATE language_jobs SET state = 'finished', text = NULL, answer = NULL, voice_file_id = NULL, interpretation = NULL, choice = NULL
      WHERE owner_id = ? AND state <> 'finished' AND expires_at <= ?
    `).bind(ownerId, now),
    env.DB.prepare(`
      SELECT update_id FROM language_jobs WHERE owner_id = ? AND state <> 'finished'
        AND (state <> 'clarify' OR interpretation IS NOT NULL)
        AND available_at <= ? ORDER BY available_at LIMIT 1
    `).bind(ownerId, now),
  ]);
  if (expired.meta.changes) console.log("language_receipts_expired", expired.meta.changes);
  const job = ready.results[0];
  if (!job) return false;
  try {
    await processLanguage(env, ownerId, job.update_id, now, deliver);
  } catch {
    console.error("language_job_failed");
    await env.DB.prepare(`
      UPDATE language_jobs SET available_at = ?
      WHERE owner_id = ? AND update_id = ? AND state <> 'finished' AND available_at <= ?
    `).bind(now + 60_000, ownerId, job.update_id, now).run();
  }
  return true;
}
