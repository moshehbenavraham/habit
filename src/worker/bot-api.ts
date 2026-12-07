import { record } from "./http.ts";

export type DeliveryResult =
  | { status: "sent"; messageId: number }
  | { status: "limited"; retryAfter: number }
  | { status: "blocked" | "failed" | "uncertain" };

export async function sendTelegram(token: string, chatId: string, text: string): Promise<DeliveryResult> {
  try {
    const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text }),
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
