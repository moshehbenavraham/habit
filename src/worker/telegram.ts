import { isLocalDate, localDate, weekStart } from "../domain/calendar.ts";
import { activeOn, progressOn } from "../domain/habits.ts";
import { sameSecret, telegramId } from "./auth.ts";
import {
  InputError, isAfterDeletion, readHabits, readOwner, startOwner, trackerData, validateLog, writeSubmission,
} from "./data.ts";
import { checkInMessage } from "./check-in-feedback.ts";
import { json, jsonObject, record } from "./http.ts";
import type { Env } from "./index.ts";
import { answerLanguage, processLanguage, queueLanguage, selectHabit } from "./language-jobs.ts";
import { saveClockPreferences } from "./schedules.ts";
import { voiceFileId } from "./voice.ts";

const WEBHOOK_SECRET = "X-Telegram-Bot-Api-Secret-Token";

function reply(chatId: string, text: string) {
  return json({ method: "sendMessage", chat_id: chatId, text });
}

async function processCheckIn(env: Env, userId: string, jobId: string, now: number, ctx?: ExecutionContext) {
  const processing = processLanguage(env, userId, jobId, now).catch(() => console.error("language_job_failed"));
  if (ctx) ctx.waitUntil(processing);
  else await processing;
}

async function habitCallback(
  env: Env, callback: Record<string, unknown>, updateId: string, now: number, ctx?: ExecutionContext,
) {
  const sender = record(callback.from);
  const message = record(callback.message);
  const chat = record(message?.chat);
  const user = telegramId(sender?.id);
  if (!user || env.TELEGRAM_OWNER_ID !== user || telegramId(chat?.id) !== user || chat?.type !== "private" ||
    sender?.is_bot !== false || typeof callback.id !== "string") return json({ ok: true });

  const match = typeof callback.data === "string" ? /^habit:(\d{1,16}):([0-3]):([01])$/.exec(callback.data) : null;
  const acknowledge = (text: string) => json({ method: "answerCallbackQuery", callback_query_id: callback.id, text });
  if (!match) return acknowledge("That habit choice is invalid.");
  const [, jobId, index, remember] = match;
  const result = await selectHabit(env.DB, user, jobId, updateId,
    { index: Number(index), remember: remember === "1" }, now, now);
  if (result === "accepted") {
    await processCheckIn(env, user, jobId, now, ctx);
    return acknowledge("Saving your check-in.");
  }
  if (result === "unavailable") return acknowledge("That habit is unavailable for this entry.");
  return acknowledge("This choice is closed. Review Today before logging again.");
}

export async function telegramWebhook(request: Request, env: Env, now: number, ctx?: ExecutionContext) {
  if (request.method !== "POST") return json({ error: "Use POST." }, 405);
  if (!sameSecret(env.TELEGRAM_WEBHOOK_SECRET, request.headers.get(WEBHOOK_SECRET))) {
    return json({ error: "Unauthorized" }, 401);
  }

  const update = await jsonObject(request);
  if (typeof update.update_id !== "number" || !Number.isSafeInteger(update.update_id) || update.update_id < 0) {
    return json({ ok: true });
  }
  const callback = record(update.callback_query);
  if (callback) return habitCallback(env, callback, String(update.update_id), now, ctx);
  const message = record(update.message);
  const chat = record(message?.chat);
  const sender = record(message?.from);
  const userId = telegramId(sender?.id);
  const chatId = telegramId(chat?.id);
  const date = message?.date;
  if (!userId || !chatId || userId !== chatId || chat?.type !== "private" || sender?.is_bot !== false ||
    typeof date !== "number" || !Number.isSafeInteger(date) || date <= 0 || date * 1000 > now + 60_000) {
    return json({ ok: true });
  }

  const text = typeof message?.text === "string" ? message.text.trim() : "";
  const command = /^\/(\w+)(?:@\w+)?(?:\s+([\s\S]*))?$/.exec(text);
  const action = command?.[1].toLowerCase();
  const args = command?.[2]?.trim() ?? "";
  if (action === "whoami" && (!env.TELEGRAM_OWNER_ID || env.TELEGRAM_OWNER_ID === userId)) {
    return reply(chatId, `Your Telegram user ID is ${userId}.`);
  }
  const voice = record(message?.voice);
  if (env.TELEGRAM_OWNER_ID !== userId || (!text && !voice)) return json({ ok: true });

  const sentAt = date * 1000;
  try {
    if (!await isAfterDeletion(env.DB, sentAt)) return json({ ok: true });
    if (action === "start") {
      await startOwner(env.DB, userId, chatId, sentAt);
      const owner = await readOwner(env.DB, userId);
      if (!owner) return json({ ok: true });
      return reply(chatId, owner.timezone
        ? "Open the dashboard from the bot menu. Use /habits, /log or /today."
        : "Set your timezone with /timezone Asia/Jerusalem, or open the dashboard from the bot menu.");
    }
    if (action && !["timezone", "habits", "log", "today", "clarify"].includes(action)) return json({ ok: true });
    const owner = await readOwner(env.DB, userId);
    if (!owner?.chat_id) return reply(chatId, "Send /start first.");
    if (action === "timezone") {
      const accepted = await saveClockPreferences(env.DB, userId, args, undefined, now, { id: update.update_id, sentAt });
      return accepted ? reply(chatId, `Timezone saved. Your dashboard uses ${args}.`) : json({ ok: true });
    }
    if (!owner.timezone) return reply(chatId, "Set your timezone first. Example /timezone Asia/Jerusalem");
    if (!action || action === "clarify") {
      if (!owner.ai_logging) return reply(chatId, "Use /log 12 Walk or enable AI logging for text and voice in Tracker Settings.");
      if (voice && !owner.ai_voice) return reply(chatId, "Enable voice check-ins in Tracker Settings, send text, or use /log.");
      const originalUpdate = String(update.update_id);
      let jobId = originalUpdate;
      let added: boolean;
      if (action === "clarify") {
        const match = /^(\d+)\s+([\s\S]+)$/.exec(args);
        if (!match) return reply(chatId, "Use /clarify with the entry number and your answer.");
        jobId = match[1];
        const selection = await selectHabit(env.DB, userId, jobId, originalUpdate, match[2], now, sentAt);
        if (selection === "unavailable") return reply(chatId, "Enter the full name of a habit that can accept this entry.");
        added = selection === "accepted" || (selection === "no_choice" &&
          await answerLanguage(env.DB, userId, jobId, originalUpdate, match[2], now, sentAt));
      } else {
        const voiceId = voice ? voiceFileId(voice) : null;
        added = await queueLanguage(env.DB, userId, jobId, text || null, owner.timezone, sentAt, now, voiceId);
      }
      if (added) await processCheckIn(env, userId, jobId, now, ctx);
      return json({ ok: true });
    }
    const today = localDate(now, owner.timezone);
    if (action === "habits") {
      const habits = await readHabits(env.DB, userId);
      const names = habits.filter((habit) => habit.archived_on === null).map((habit) => habit.name);
      return reply(chatId, names.length
        ? `${names.join("\n").slice(0, 3800)}\n\nExample /log 12 Walk`
        : "Create your first habit in the dashboard.");
    }
    if (action === "today") {
      const data = await trackerData(env.DB, userId, weekStart(today, owner.week_starts_on), today);
      const rows = progressOn(data, today, owner.week_starts_on).filter((row) => row.scheduled);
      return reply(chatId, rows.length
        ? rows.map(({ habit, goal, total, complete }) =>
          `${complete ? "✓ " : ""}${habit.name} · ${total / 1000}/${goal.target_milli / 1000} ${habit.unit}`)
          .join("\n").slice(0, 4000)
        : "You have no habits scheduled today.");
    }

    const receipt = await env.DB.prepare(
      "SELECT 1 FROM submissions WHERE owner_id = ? AND source = 'telegram' AND source_key = ?",
    ).bind(userId, String(update.update_id)).first();
    if (receipt) return json({ ok: true });
    const entry = /^(\d+(?:\.\d+)?)\s+(.+?)(?:\s+@(\d{4}-\d{2}-\d{2}))?$/.exec(args);
    if (!entry) return reply(chatId, "Use /log 12 Walk or /log 12 Walk @2026-12-06.");
    const [, quantity, name, explicitDate] = entry;
    const occurredAt = sentAt;
    const creditedOn = explicitDate ?? localDate(occurredAt, owner.timezone);
    if (!isLocalDate(creditedOn) || creditedOn > today) {
      throw new InputError("Choose a date when the habit was active, up to today.");
    }
    const nameKey = name.normalize("NFKC").toLowerCase();
    const habits = await readHabits(env.DB, userId);
    const matching = habits.filter((habit) => habit.name.toLowerCase() === nameKey && activeOn(habit, creditedOn));
    if (matching.length === 0) return reply(chatId, "Habit unavailable. Use /habits to see your active habits.");
    if (matching.length > 1) return reply(chatId, "More than one habit used that name on this date. Add the entry in the dashboard.");
    const [habit] = matching;
    const event = validateLog(habits, {
      habitId: habit.id, quantity: Number(quantity), date: creditedOn, timezone: owner.timezone,
      occurredAt: explicitDate ? null : occurredAt,
    }, today);
    const submission = await writeSubmission(env.DB, userId, "telegram", String(update.update_id), [event], now, false, sentAt);
    return submission
      ? reply(chatId, checkInMessage(`Logged ${event.quantityMilli / 1000} ${habit.unit} for ${habit.name} on ${event.date}.`, submission.milestones))
      : json({ ok: true });
  } catch (error) {
    if (error instanceof InputError) return reply(chatId, error.message);
    throw error;
  }
}
