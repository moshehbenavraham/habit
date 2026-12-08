import type { TrackerData } from "../domain/habits.ts";
import type { Schedule } from "../domain/scheduling.ts";

export interface Dashboard extends TrackerData {
  today: string | null;
  deliveryEnabled: boolean;
  deliveryPaused: boolean;
  schedules: Schedule[];
  preferences: {
    timezone: string | null;
    weekStartsOn: 0 | 1;
    aiLogging: boolean;
    aiVoice: boolean;
    aiCoaching: boolean;
  };
}

interface TelegramWindow extends Window {
  Telegram?: {
    WebApp?: { initData: string; ready(): void; expand(): void };
  };
}

export const telegram = (window as TelegramWindow).Telegram?.WebApp;

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message);
  }
}

export async function api<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  if (!telegram?.initData) throw new Error("Open the tracker from the bot’s Telegram menu.");
  const response = await fetch(`/api/${path}`, {
    method,
    cache: "no-store",
    headers: {
      "X-Telegram-Init-Data": telegram.initData,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw new ApiError(result.error || "The tracker could not complete the request.", response.status, result.code);
  return result as T;
}
