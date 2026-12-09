// Run from the release checkout with Node 24 and --env-file=.env.
const [operation, root, expectedBot, flag, ...extra] = process.argv.slice(2);
const WEBHOOK_UPDATES = ["message", "callback_query"];

async function telegram(method, payload = {}) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error("TELEGRAM_BOT_TOKEN is missing.");
  let reply;
  try {
    const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    reply = await response.json();
  } catch {
    throw new Error(`${method} response unavailable. Read back the state before retrying.`);
  }
  if (!reply?.ok) throw new Error(`${method} failed (Telegram ${Number(reply?.error_code) || "error"}).`);
  return reply.result;
}

async function webhook(origin) {
  const url = origin + "/telegram/webhook";
  let info = await telegram("getWebhookInfo");
  if (flag === "--set") {
    const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
    if (!secret || !/^[A-Za-z0-9_-]{1,256}$/.test(secret)) {
      throw new Error("A valid TELEGRAM_WEBHOOK_SECRET matching the Worker is required.");
    }
    await telegram("setWebhook", {
      url, secret_token: secret, allowed_updates: WEBHOOK_UPDATES, drop_pending_updates: false,
    });
    info = await telegram("getWebhookInfo");
  }
  const target = info.url === url ? "matches" : info.url ? "different" : "unset";
  const updatesMatch = info.allowed_updates?.length === WEBHOOK_UPDATES.length &&
    WEBHOOK_UPDATES.every((type) => info.allowed_updates.includes(type));
  console.log(JSON.stringify({
    target, updatesMatch, pending: info.pending_update_count, lastErrorUnix: info.last_error_date ?? null,
  }));
  return target === "matches" && updatesMatch;
}

async function menu(origin) {
  const owner = process.env.TELEGRAM_OWNER_ID;
  if (!/^[1-9]\d*$/.test(owner ?? "") || !Number.isSafeInteger(Number(owner))) {
    throw new Error("The trusted numeric TELEGRAM_OWNER_ID is required for the private menu.");
  }
  const chat = { chat_id: Number(owner) };
  const expected = { type: "web_app", text: "Tracker", web_app: { url: origin + "/" } };
  const matches = button => button.type === expected.type && button.text === expected.text &&
    [origin, expected.web_app.url].includes(button.web_app?.url);
  let button = await telegram("getChatMenuButton", chat);
  if (flag === "--set" && !matches(button)) {
    await telegram("setChatMenuButton", { ...chat, menu_button: expected });
    button = await telegram("getChatMenuButton", chat);
  }
  console.log(matches(button) ? "Owner menu matches." : "Owner menu differs.");
  return matches(button);
}

async function main() {
  if (!["webhook", "menu"].includes(operation) || !expectedBot || (flag && flag !== "--set") || extra.length) {
    throw new Error("Usage: telegram.mjs webhook|menu HTTPS_ROOT BOT_USERNAME [--set]");
  }
  if (!URL.canParse(root)) throw new Error("Expected the Worker's HTTPS root.");
  const url = new URL(root);
  if (url.protocol !== "https:" || ![url.origin, url.origin + "/"].includes(root)) {
    throw new Error("Expected the Worker's HTTPS root.");
  }
  const bot = await telegram("getMe");
  if (bot.username?.toLowerCase() !== expectedBot.replace(/^@/, "").toLowerCase()) {
    throw new Error("Bot identity differs from the intended production bot.");
  }
  const matched = operation === "webhook" ? await webhook(url.origin) : await menu(url.origin);
  if (!matched) process.exitCode = 2;
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
