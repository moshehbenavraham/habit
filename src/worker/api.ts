import { localDate } from "../domain/calendar.ts";
import { verifyInitData } from "./auth.ts";
import {
  archiveHabit, correctLog, InputError, readOwner, removeLog, saveHabit, savePreferences,
  trackerData, validateLog, writeSubmission,
} from "./data.ts";
import { json, jsonObject } from "./http.ts";
import type { Env } from "./index.ts";
import { languageConsent } from "./language-jobs.ts";

export async function dashboardApi(request: Request, env: Env, path: string, now: number) {
  const raw = request.headers.get("X-Telegram-Init-Data") ?? "";
  if (!env.TELEGRAM_OWNER_ID) return json({ error: "Owner setup is pending." }, 403);
  const id = await verifyInitData(raw, env.TELEGRAM_BOT_TOKEN ?? "", now);
  if (!id) return json({ error: "Reopen the Mini App from Telegram to continue." }, 401);
  if (id !== env.TELEGRAM_OWNER_ID) return json({ error: "This tracker is private." }, 403);

  const owner = await readOwner(env.DB, id);
  if (!owner?.chat_id) return json({ error: "Send /start to the bot, then reopen the Mini App." }, 409);
  const today = owner.timezone ? localDate(now, owner.timezone) : null;
  const { method } = request;

  if (method === "GET" && path === "/api/dashboard") {
    return json({
      preferences: {
        timezone: owner.timezone, weekStartsOn: owner.week_starts_on, aiLogging: owner.ai_logging === 1,
      },
      today,
      ...await trackerData(env.DB, id),
    });
  }

  if (method === "PUT" && path === "/api/preferences") {
    const body = await jsonObject(request);
    await savePreferences(env.DB, id, body.timezone, body.weekStartsOn);
    return json({ saved: true });
  }

  if (method === "PUT" && path === "/api/ai-preferences") {
    const body = await jsonObject(request);
    await languageConsent(env.DB, id, body.aiLogging);
    return json({ saved: true });
  }

  if (!today || !owner.timezone) return json({ error: "Set your timezone in Settings first." }, 409);
  const habitMatch = /^\/api\/habits\/([0-9a-f-]{36})$/.exec(path);
  const logMatch = /^\/api\/logs\/([0-9a-f-]{36}\.\d+)$/.exec(path);

  if ((method === "POST" && path === "/api/habits") || (method === "PUT" && habitMatch)) {
    const { name, unit, period, target, weekdays } = await jsonObject(request);
    const savedId = await saveHabit(env.DB, id, today, { name, unit, period, target, weekdays }, habitMatch?.[1]);
    return json({ id: savedId }, habitMatch ? 200 : 201);
  }
  if (method === "DELETE" && habitMatch) {
    await archiveHabit(env.DB, id, habitMatch[1], today);
    return json({ saved: true });
  }

  if (method === "POST" && path === "/api/logs") {
    const { operationId, habitId, quantity, date } = await jsonObject(request);
    if (typeof operationId !== "string" || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(operationId)) {
      throw new InputError("A valid operation ID is required.");
    }
    const saved = await env.DB.prepare(
      "SELECT 1 FROM submissions WHERE owner_id = ? AND source = 'dashboard' AND source_key = ?",
    ).bind(id, operationId).first();
    if (saved) return json({ saved: true });
    const { habits } = await trackerData(env.DB, id);
    const event = validateLog(habits, {
      habitId, quantity, date, timezone: owner.timezone, occurredAt: date === today ? now : null,
    }, today);
    const accepted = await writeSubmission(env.DB, id, "dashboard", operationId, [event], now);
    return json({ saved: true }, accepted ? 201 : 200);
  }

  if (method === "PUT" && logMatch) {
    const body = await jsonObject(request);
    await correctLog(env.DB, id, logMatch[1], body.quantity, body.date, today);
    return json({ saved: true });
  }
  if (method === "DELETE" && logMatch) {
    await removeLog(env.DB, id, logMatch[1]);
    return json({ saved: true });
  }
  return json({ error: "Not found" }, 404);
}
