import { isLocalDate, localDate } from "../domain/calendar.ts";
import type { CheckInSaved } from "../domain/habits.ts";
import { MAX_REMINDER_NOTES_LENGTH } from "../domain/scheduling.ts";
import { verifyInitData } from "./auth.ts";
import { checkInMessage } from "./check-in-feedback.ts";
import {
  AFTER_DELETION, ActivitiesChangedError, archiveHabit, correctLog, InputError, isAfterDeletion, quantityMilli, readHabits, readOwner,
  removeLog, REOPEN_TRACKER, saveHabit, trackerSnapshot, validateLog, writeSubmission,
} from "./data.ts";
import { json, jsonObject } from "./http.ts";
import type { Env } from "./index.ts";
import { languageConsent } from "./language-jobs.ts";
import { controlSchedule, saveClockPreferences, saveSchedule, visibleSchedulesQuery } from "./schedules.ts";
import { coachingConsent } from "./coaching.ts";
import { deleteOwnerData, exportSchedulesQuery, formatOwnerExport } from "./privacy.ts";

// A JSON-escaped supplementary code point can take 12 characters, plus the schedule fields.
const MAX_SCHEDULE_BODY_LENGTH = MAX_REMINDER_NOTES_LENGTH * 12 + 1024;

async function savedOperation(db: D1Database, ownerId: string, operationId: string, habitId: unknown,
  quantity: unknown, date: unknown, issuedAt: number,
) {
  const existing = await db.prepare(`
    SELECT json_extract(interpretation, '$[0].habitId') AS habitId,
      json_extract(interpretation, '$[0].quantityMilli') AS amount,
      json_extract(interpretation, '$[0].date') AS date,
      json_array_length(interpretation) = 0 AS dayChanged
    FROM submissions WHERE owner_id = ? AND source = 'dashboard' AND source_key = ? AND ${AFTER_DELETION}
  `).bind(ownerId, operationId, issuedAt).first<{ habitId: string; amount: number; date: string; dayChanged: number }>();
  if (!existing) return null;
  if (existing.dayChanged) {
    return json({ code: "day_changed", error: "The tracker date changed. Review Today before logging again." }, 409);
  }
  if (existing.habitId !== habitId || existing.amount !== quantityMilli(quantity) ||
    (date !== undefined && existing.date !== date)) {
    return json({ error: "The earlier save completed with different details. Review it in History before adding another entry." }, 409);
  }
  return json({ saved: true, message: checkInMessage("Check-in saved.") } satisfies CheckInSaved);
}

export async function dashboardApi(request: Request, env: Env, path: string, now: number) {
  const enteredAt = Date.now();
  const raw = request.headers.get("X-Telegram-Init-Data") ?? "";
  if (!env.TELEGRAM_OWNER_ID) return json({ error: "Owner setup is pending." }, 403);
  const session = await verifyInitData(raw, env.TELEGRAM_BOT_TOKEN ?? "", now);
  const reopen = () => json({ error: REOPEN_TRACKER }, 401);
  if (!session) return reopen();
  const { id, issuedAt } = session;
  if (id !== env.TELEGRAM_OWNER_ID) return json({ error: "This tracker is private." }, 403);

  const { method } = request;
  const startBot = () => json({ error: "Send /start to the bot, then reopen the Mini App." }, 409);
  if (method === "GET" && (path === "/api/dashboard" || path === "/api/export")) {
    const exporting = path === "/api/export";
    const query = exporting ? exportSchedulesQuery : visibleSchedulesQuery;
    const snapshot = await trackerSnapshot(env.DB, id, issuedAt, query(env.DB, id));
    if (snapshot.status === "deleted") return reopen();
    if (snapshot.status === "unpaired") return startBot();
    const { owner, data, schedules } = snapshot;
    if (exporting) return json(formatOwnerExport(owner, data, schedules, now));
    return json({
      preferences: {
        timezone: owner.timezone, weekStartsOn: owner.week_starts_on,
        aiLogging: owner.ai_logging === 1, aiVoice: owner.ai_voice === 1, aiCoaching: owner.ai_coaching === 1,
      },
      today: owner.timezone ? localDate(now, owner.timezone) : null,
      deliveryEnabled: owner.delivery_enabled === 1,
      deliveryPaused: env.REMINDER_DELIVERY_PAUSED === "true",
      schedules,
      ...data,
    });
  }

  const owner = await readOwner(env.DB, id);
  if (!await isAfterDeletion(env.DB, issuedAt)) return reopen();
  if (!owner?.chat_id) return startBot();
  const today = owner.timezone ? localDate(now, owner.timezone) : null;

  if (method === "PUT" && path === "/api/preferences") {
    const body = await jsonObject(request);
    await saveClockPreferences(env.DB, id, body.timezone, body.weekStartsOn, now, undefined, issuedAt);
    return json({ saved: true });
  }

  if (method === "PUT" && path === "/api/ai-preferences") {
    const body = await jsonObject(request);
    await languageConsent(env.DB, id, body.aiLogging, body.aiVoice, issuedAt);
    return json({ saved: true });
  }

  if (method === "DELETE" && path === "/api/data") {
    const body = await jsonObject(request);
    const deletedAt = now + Math.max(0, Date.now() - enteredAt);
    const deleted = await deleteOwnerData(env.DB, id, body.confirmation, deletedAt, issuedAt);
    return deleted ? json({ deleted: true }) : reopen();
  }

  if (method === "PUT" && path === "/api/coaching") {
    const body = await jsonObject(request);
    await coachingConsent(env.DB, id, body.enabled, issuedAt);
    return json({ saved: true });
  }

  if (!today || !owner.timezone) return json({ error: "Set your timezone in Settings first." }, 409);
  const habitMatch = /^\/api\/habits\/([0-9a-f-]{36})$/.exec(path);
  const logMatch = /^\/api\/logs\/([0-9a-f-]{36}\.\d+)$/.exec(path);

  const scheduleMatch = /^\/api\/schedules\/([0-9a-f-]{36})$/.exec(path);
  if ((method === "POST" && path === "/api/schedules") || (method === "PUT" && scheduleMatch)) {
    const body = await jsonObject(request, MAX_SCHEDULE_BODY_LENGTH);
    const savedId = await saveSchedule(env.DB, owner, now, body, scheduleMatch?.[1], issuedAt);
    return json({ id: savedId }, scheduleMatch ? 200 : 201);
  }
  if (method === "PATCH" && scheduleMatch) {
    const body = await jsonObject(request);
    await controlSchedule(env.DB, owner, scheduleMatch[1], body.action, body.revision, now, issuedAt);
    return json({ saved: true });
  }

  if ((method === "POST" && path === "/api/habits") || (method === "PUT" && habitMatch)) {
    const { name, unit, period, target, weekdays, activities, expectedActivities } = await jsonObject(request);
    try {
      const savedId = await saveHabit(env.DB, id, today, {
        name, unit, period, target, weekdays, activities, expectedActivities,
      }, habitMatch?.[1], issuedAt);
      return json({ id: savedId }, habitMatch ? 200 : 201);
    } catch (error) {
      if (error instanceof ActivitiesChangedError) return json({ code: "activities_changed", error: error.message }, 409);
      throw error;
    }
  }
  if (method === "DELETE" && habitMatch) {
    await archiveHabit(env.DB, id, habitMatch[1], today, issuedAt);
    return json({ saved: true });
  }

  if (method === "POST" && path === "/api/logs") {
    const { operationId, habitId, quantity, date, expectedToday } = await jsonObject(request);
    if (typeof operationId !== "string" || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(operationId)) {
      throw new InputError("A valid operation ID is required.");
    }
    if (expectedToday !== undefined && (date !== undefined || !isLocalDate(expectedToday))) {
      throw new InputError("Provide a valid displayed day or an explicit check-in date.");
    }
    const receiptDate = expectedToday ?? date;
    const stale = expectedToday !== undefined && expectedToday !== today;
    if (stale) {
      // Reserve the operation ID so an in-flight copy cannot save after a day_changed response.
      await env.DB.prepare(`
        INSERT INTO submissions (id, owner_id, source, source_key, state, interpretation, created_at)
        SELECT ?, id, 'dashboard', ?, 'complete', '[]', ? FROM owners
        WHERE id = ? AND ${AFTER_DELETION}
        ON CONFLICT (owner_id, source, source_key) DO NOTHING
      `).bind(crypto.randomUUID(), operationId, now, id, issuedAt).run();
    }
    const saved = await savedOperation(env.DB, id, operationId, habitId, quantity, receiptDate, issuedAt);
    if (saved) return saved;
    if (stale) return reopen();
    const habits = await readHabits(env.DB, id);
    const creditedOn = date === undefined ? today : date;
    const event = validateLog(habits, {
      habitId, quantity, date: creditedOn, timezone: owner.timezone, occurredAt: creditedOn === today ? now : null,
    }, today);
    const submission = await writeSubmission(env.DB, id, "dashboard", operationId, [event], now, false, issuedAt);
    if (submission) {
      return json({ saved: true, message: checkInMessage("Check-in saved.", submission.milestones) } satisfies CheckInSaved, 201);
    }
    if (!await isAfterDeletion(env.DB, issuedAt)) return reopen();
    return (await savedOperation(env.DB, id, operationId, habitId, quantity, receiptDate, issuedAt)) ??
      json({ error: "Temporarily unavailable. Retry shortly." }, 503);
  }

  if (method === "PUT" && logMatch) {
    const body = await jsonObject(request);
    await correctLog(env.DB, id, logMatch[1], body.quantity, body.date, today, issuedAt);
    return json({ saved: true });
  }
  if (method === "DELETE" && logMatch) {
    await removeLog(env.DB, id, logMatch[1], issuedAt);
    return json({ saved: true });
  }
  return json({ error: "Not found" }, 404);
}
