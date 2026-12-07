const DAY = 86_400_000;
const dateFormatters = new Map<string, Intl.DateTimeFormat>();

export function isLocalDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const instant = Date.parse(value);
  return Number.isFinite(instant) && new Date(instant).toISOString().slice(0, 10) === value;
}

export function addDays(date: string, amount: number): string {
  return new Date(Date.parse(date) + amount * DAY).toISOString().slice(0, 10);
}

export function weekday(date: string): number {
  return new Date(date).getUTCDay();
}

export function weekStart(date: string, startsOn: number): string {
  return addDays(date, -((weekday(date) + 7 - startsOn) % 7));
}

export function isTimezone(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 64 || !/^[a-z][a-z0-9_+/-]*$/i.test(value)) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export function localDate(instant: number, timezone: string): string {
  const key = timezone.toLowerCase();
  let formatter = dateFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit",
    });
    if (dateFormatters.size >= 32) dateFormatters.clear();
    dateFormatters.set(key, formatter);
  }
  const value = formatter.format(instant);
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const parts = formatter.formatToParts(instant);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((entry) => entry.type === type)?.value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}
