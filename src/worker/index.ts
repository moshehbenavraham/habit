import { dashboardApi } from "./api.ts";
import { DeletedSessionError, InputError } from "./data.ts";
import { json } from "./http.ts";
import { telegramWebhook } from "./telegram.ts";
import { recoverLanguage } from "./language-jobs.ts";
import { runReminders } from "./reminder-delivery.ts";

export interface Env {
  ASSETS: Fetcher;
  DB: D1Database;
  AI: Ai;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  TELEGRAM_OWNER_ID?: string;
  REMINDER_DELIVERY_PAUSED?: string;
  MAINTENANCE_MODE?: string;
}

export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(request.url);
    try {
      if (env.MAINTENANCE_MODE === "true" && (pathname === "/telegram/webhook" || pathname.startsWith("/api/"))) {
        return json({ error: "The tracker is temporarily in maintenance." }, 503);
      }
      if (pathname === "/telegram/webhook") return await telegramWebhook(request, env, Date.now(), ctx);
      if (pathname.startsWith("/api/")) return await dashboardApi(request, env, pathname, Date.now());
      if (pathname === "/api") return json({ error: "Not found" }, 404);
      return await env.ASSETS.fetch(request);
    } catch (error) {
      if (error instanceof DeletedSessionError) return json({ error: error.message }, 401);
      if (error instanceof InputError) return json({ error: error.message }, 400);
      console.error(pathname === "/telegram/webhook" ? "webhook_failure" : "request_failure");
      return json({ error: "Temporarily unavailable. Retry shortly." }, 503);
    }
  },
  async scheduled(event: ScheduledController, env: Env) {
    if (env.MAINTENANCE_MODE === "true") return;
    const now = Date.now();
    if (Math.floor(event.scheduledTime / 60_000) % 5 === 0) {
      if (!await recoverLanguage(env, now)) await runReminders(env, Date.now());
    } else if (!await runReminders(env, now)) {
      await recoverLanguage(env, now);
    }
  },
} satisfies ExportedHandler<Env>;
