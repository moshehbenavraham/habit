import { addDays, localDate, weekday } from "./calendar.ts";

export const MAX_REMINDER_NOTES_LENGTH = 16_384;

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const offsets = new Map<string, Intl.DateTimeFormat>();

export interface ScheduleRule {
  minute: number;
  weekdays: number;
  timezone: string;
}

export interface Schedule extends ScheduleRule {
  id: string;
  habit_id: string | null;
  kind: "habit" | "weekly";
  notes: string;
  enabled: 0 | 1;
  revision: number;
  next_due_at: number;
  next_due_on: string;
  ready_at: number;
  snoozed_until: number | null;
}

function timezoneOffset(timezone: string, instant: number): number {
  const key = timezone.toLowerCase();
  let formatter = offsets.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en", { timeZone: timezone, timeZoneName: "longOffset" });
    if (offsets.size >= 32) offsets.clear();
    offsets.set(key, formatter);
  }
  const offset = formatter.formatToParts(instant).find(({ type }) => type === "timeZoneName")?.value;
  if (offset === "GMT") return 0;
  const match = /^GMT([+-])(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(offset ?? "");
  if (!match) throw new Error("timezone_offset");
  return (match[1] === "-" ? -1 : 1) * ((Number(match[2]) * 60 + Number(match[3])) * MINUTE_MS +
    Number(match[4] ?? 0) * 1000);
}

export function wallMinute(date: string, minute: number, timezone: string): number {
  const intended = Date.parse(date) + minute * MINUTE_MS;
  const before = timezoneOffset(timezone, intended - DAY_MS);
  const after = timezoneOffset(timezone, intended + DAY_MS);
  if (before === after) return intended - before;

  const candidates = [intended - before, intended - after].sort((left, right) => left - right);
  for (const instant of candidates) {
    if (instant + timezoneOffset(timezone, instant) === intended) return instant;
  }
  // The local minute fell inside a gap. Choose the first real minute after the offset change.
  let [low, high] = candidates.map((instant) => Math.floor(instant / MINUTE_MS));
  while (high - low > 1) {
    const midpoint = Math.floor((high + low) / 2);
    if (timezoneOffset(timezone, midpoint * MINUTE_MS) === before) low = midpoint;
    else high = midpoint;
  }
  return high * MINUTE_MS;
}

export function nextOccurrence(rule: ScheduleRule, after: number, startingOn?: string) {
  const start = startingOn ?? localDate(after, rule.timezone);
  for (let offset = 0; offset <= 7; offset++) {
    const date = addDays(start, offset);
    if (!(rule.weekdays & (1 << weekday(date)))) continue;
    const at = wallMinute(date, rule.minute, rule.timezone);
    if (at > after) return { at, date };
  }
  throw new Error("no_next_occurrence");
}
