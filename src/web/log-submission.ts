import { useState } from "react";
import { ApiError } from "./client.ts";
import { message } from "./forms.tsx";
import type { Mutate } from "./forms.tsx";

type LogDetails = { habitId: string; quantity: number } &
  ({ date: string; expectedToday?: never } | { expectedToday: string; date?: never });

type LogAttempt = LogDetails & { operationId: string };

export function useLogSubmission(mutate: Mutate) {
  const [retry, setRetry] = useState<LogAttempt | null>(null);

  async function save(details: LogDetails) {
    const attempt = retry ?? { ...details, operationId: crypto.randomUUID() };
    try {
      await mutate("logs", "POST", attempt);
      setRetry(null);
      return true;
    } catch (error) {
      if (error instanceof ApiError && error.code === "day_changed") {
        setRetry(null);
        return false;
      }
      if (error instanceof ApiError && error.status === 400) {
        setRetry(null);
        throw error;
      }
      setRetry(attempt);
      throw new Error(`${message(error)} Retry to confirm the check-in for ${attempt.date ?? attempt.expectedToday}.`);
    }
  }

  return { retry, save };
}
