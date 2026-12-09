import { record } from "./http.ts";

export type DeliveryResult =
  | { status: "sent"; messageId: number }
  | { status: "limited"; retryAfter: number }
  | { status: "blocked" | "failed" | "uncertain" };

export type InlineKeyboard = { text: string; callback_data: string }[][];

export function sendTelegram(token: string, chatId: string, text: string, keyboard?: InlineKeyboard): Promise<DeliveryResult> {
  return sendTelegramRequest(token, chatId, "sendMessage", {
    text, ...(keyboard && { reply_markup: { inline_keyboard: keyboard } }),
  });
}

export function sendTelegramReminder(token: string, chatId: string, text: string): Promise<DeliveryResult> {
  // Telegram supports 4,096 characters in a standard message and 32,768 in a rich message.
  if (text.length <= 4096 || [...text].length <= 4096) return sendTelegram(token, chatId, text);
  return sendTelegramRequest(token, chatId, "sendRichMessage", {
    rich_message: { blocks: [{ type: "paragraph", text }] },
  });
}

async function sendTelegramRequest(
  token: string, chatId: string, method: "sendMessage" | "sendRichMessage", content: Record<string, unknown>,
): Promise<DeliveryResult> {
  try {
    const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, ...content }),
      signal: AbortSignal.timeout(8000),
    });
    const data = record(await response.json());
    const result = record(data?.result);
    if (response.ok && data?.ok === true && typeof result?.message_id === "number") {
      return { status: "sent", messageId: result.message_id };
    }
    if (data?.ok !== false || response.status >= 500) return { status: "uncertain" };
    if (data.error_code === 403) return { status: "blocked" };
    const delay = record(data.parameters)?.retry_after;
    if (data.error_code === 429 && typeof delay === "number" && Number.isSafeInteger(delay) && delay > 0) {
      return { status: "limited", retryAfter: delay };
    }
    return { status: "failed" };
  } catch {
    return { status: "uncertain" };
  }
}
