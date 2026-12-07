import { dashboardApi } from "./api.ts";
import { InputError } from "./data.ts";
import { json } from "./http.ts";
import { telegramWebhook } from "./telegram.ts";

export interface Env {
  ASSETS: Fetcher;
  DB: D1Database;
  AI: Ai;
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  TELEGRAM_OWNER_ID?: string;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);
    try {
      if (pathname === "/telegram/webhook") return await telegramWebhook(request, env, Date.now());
      if (pathname.startsWith("/api/")) return await dashboardApi(request, env, pathname, Date.now());
      if (pathname === "/api") return json({ error: "Not found" }, 404);
      return await env.ASSETS.fetch(request);
    } catch (error) {
      if (error instanceof InputError) return json({ error: error.message }, 400);
      console.error(pathname === "/telegram/webhook" ? "webhook_failure" : "request_failure");
      return json({ error: "Temporarily unavailable. Retry shortly." }, 503);
    }
  },
} satisfies ExportedHandler<Env>;
