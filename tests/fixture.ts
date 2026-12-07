import { createHmac } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import type { TestContext } from "node:test";
import { URL } from "node:url";
import { Miniflare } from "miniflare";

export const ownerId = "4503599627370001";
export const token = "123456:synthetic-local-only";
export const webhookSecret = "local_webhook_secret";

export async function testDatabase(t: TestContext, afterOwnerMigration?: (db: D1Database) => Promise<void>) {
  const runtime = new Miniflare({
    workers: [{ config: {
      name: "habit-tests",
      compatibilityDate: "2026-12-03",
      manifest: {
        mainModule: "index.js",
        modules: { "index.js": { type: "esm", contents: "export default {}" } },
      },
      env: { DB: { type: "d1", id: "habit-tests" } },
    } }],
  });
  t.after(() => runtime.dispose());
  const db = await runtime.getD1Database("DB") as unknown as D1Database;
  const folder = new URL("../migrations/", import.meta.url);
  for (const filename of (await readdir(folder)).filter((name) => name.endsWith(".sql")).sort()) {
    const sql = await readFile(new URL(filename, folder), "utf8");
    await db.batch(sql.split(";").filter((statement) => statement.trim()).map((statement) => db.prepare(statement)));
    if (filename === "0001_owner.sql") await afterOwnerMigration?.(db);
  }
  return db;
}

export function signInitData(now: number, userId = ownerId, secret = token) {
  const user = JSON.stringify({ id: Number(userId), first_name: "Test Owner" });
  const authDate = String(Math.floor(now / 1000));
  const signature = "synthetic_signature";
  const key = createHmac("sha256", "WebAppData").update(secret).digest();
  const hash = createHmac("sha256", key).update(
    `auth_date=${authDate}\nsignature=${signature}\nuser=${user}`,
  ).digest("hex");
  return new URLSearchParams({ user, auth_date: authDate, signature, hash }).toString();
}

export function telegramUpdate(text: string, update: number, now: number, id = ownerId, type = "private") {
  return {
    update_id: update,
    message: {
      date: Math.floor(now / 1000),
      from: { id: Number(id), is_bot: false },
      chat: { type, id: Number(id) },
      text,
    },
  };
}
