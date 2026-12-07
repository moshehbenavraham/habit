import assert from "node:assert/strict";
import test from "node:test";
import worker from "../src/worker/index.ts";
import type { Env } from "../src/worker/index.ts";
import { ownerId, signInitData, telegramUpdate, testDatabase, token, webhookSecret } from "./fixture.ts";

const shell = {
  ASSETS: { fetch: () => Promise.resolve(new Response("Mini App")) },
} as unknown as Env;

test("reserved paths reach the Worker and other paths can use assets", async () => {
  for (const [path, status] of [["/api", 404], ["/api/unknown", 403], ["/telegram/webhook", 405]] as const) {
    const result = await worker.fetch(new Request(new URL(path, "https://habit.test")), shell);
    assert.equal(result.status, status);
    assert.equal(result.headers.get("Content-Type"), "application/json");
  }
  const asset = await worker.fetch(new Request("https://habit.test/history"), shell);
  assert.equal(await asset.text(), "Mini App");
});

test("authentication happens before touching database bindings", async () => {
  const now = Date.now();
  const env = { ...shell, TELEGRAM_OWNER_ID: ownerId, TELEGRAM_BOT_TOKEN: token };
  const valid = signInitData(now);
  for (const [raw, status] of [
    ["", 401],
    [valid.replace("Test+Owner", "Other+Owner"), 401],
    [valid + "&auth_date=123", 401],
    [signInitData(now - 3_601_000), 401],
    [signInitData(now, "102"), 403],
  ] as const) {
    const result = await worker.fetch(new Request("https://habit.test/api/dashboard", {
      headers: { "X-Telegram-Init-Data": raw },
    }), env);
    assert.equal(result.status, status);
  }
});

test("Telegram and Mini App share entries, preserve ownership, and deduplicate retries", async (t) => {
  const db = await testDatabase(t);
  const env = {
    ...shell, DB: db, TELEGRAM_OWNER_ID: ownerId, TELEGRAM_WEBHOOK_SECRET: webhookSecret, TELEGRAM_BOT_TOKEN: token,
  };
  const now = Date.now();
  const web = (path: string, method = "GET", data?: unknown, id = ownerId) => worker.fetch(
    new Request(new URL("/api/" + path, "https://habit.test"), {
      method, headers: { "X-Telegram-Init-Data": signInitData(now, id) },
      body: data === undefined ? undefined : JSON.stringify(data),
    }), env);
  const bot = (text: string, id: number, sender = ownerId, type = "private", secret = webhookSecret) =>
    worker.fetch(new Request("https://habit.test/telegram/webhook", {
      method: "POST",
      headers: { "X-Telegram-Bot-Api-Secret-Token": secret },
      body: JSON.stringify(telegramUpdate(text, id, now, sender, type)),
    }), env);

  assert.equal((await web("dashboard")).status, 409);
  assert.equal((await bot("/start", 1, ownerId, "private", "wrong")).status, 401);
  assert.deepEqual(await (await bot("/start", 2, ownerId, "group")).json(), { ok: true });
  assert.deepEqual(await (await bot("/start", 3, "23")).json(), { ok: true });
  assert.equal((await web("dashboard")).status, 409);
  assert.match((await (await bot("/start", 4)).json() as { text: string }).text, /timezone/);
  assert.equal((await web("preferences", "PUT", { timezone: "Asia/Jerusalem", weekStartsOn: 1 })).status, 200);
  const created = await web("habits", "POST", {
    name: "Walk", unit: "minutes", target: 20, period: "day", weekdays: 127,
  });
  assert.equal(created.status, 201);
  const { id } = await created.json() as { id: string };
  assert.match((await (await bot("/log 12 Walk", 5)).json() as { text: string }).text, /Logged 12/);
  assert.deepEqual(await (await bot("/log 12 Walk", 5)).json(), { ok: true });
  const first = await (await web("dashboard")).json() as { today: string; logs: unknown[] };
  assert.equal(first.logs.length, 1);
  const payload = { habitId: id, quantity: 8, operationId: crypto.randomUUID() };
  assert.equal((await web("logs", "POST", payload)).status, 201);
  assert.equal((await web("logs", "POST", payload)).status, 200);
  assert.equal((await web("logs", "POST", { ...payload, quantity: 9 })).status, 409);
  assert.equal((await web("logs", "POST", { ...payload, operationId: crypto.randomUUID() }, "23")).status, 403);
  assert.match((await (await bot("/today", 6)).json() as { text: string }).text, /✓ Walk · 20\/20/);
  const reloaded = await (await web("dashboard")).json() as {
    logs: { id: string; quantity_milli: number }[];
  };
  assert.equal(reloaded.logs.length, 2);
  const correction = reloaded.logs.find((log) => log.quantity_milli === 8_000)!;
  assert.equal((await web("logs/" + correction.id, "PUT", { quantity: 4, date: first.today })).status, 200);
  assert.match((await (await bot("/today", 7)).json() as { text: string }).text, /Walk · 16\/20/);
});

test("maintenance pauses intake and scheduled work while serving the Mini App", async () => {
  const env = { ...shell, MAINTENANCE_MODE: "true", TELEGRAM_OWNER_ID: ownerId };
  for (const path of ["/api/dashboard", "/telegram/webhook"]) {
    const response = await worker.fetch(new Request("https://habit.test" + path), env);
    assert.equal(response.status, 503);
  }
  assert.equal(await (await worker.fetch(new Request("https://habit.test"), env)).text(), "Mini App");
  await worker.scheduled({ cron: "* * * * *", scheduledTime: Date.now(), noRetry() {} }, env);
});