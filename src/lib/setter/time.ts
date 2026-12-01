/**
 * Zeitzonen, Geschäftszeiten, Nachtruhe und 24-h-Fenster — sommerzeitsicher
 * über Intl, ohne Zusatzbibliothek. Alle Zeitpunkte sind Date (UTC); lokale
 * Angaben (Wochentag, Uhrzeit) gelten in der Zeitzone des Setters.
 */

export type BusinessHours = {
  /** ISO-Wochentage: 1 = Montag … 7 = Sonntag */
  days: number[];
  /** "HH:MM" */
  from: string;
  /** "HH:MM", exklusiv */
  to: string;
};

export const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;
export const QUIET_FROM_MINUTES = 22 * 60;
export const QUIET_TO_MINUTES = 7 * 60;
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let format = formatters.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
      weekday: "short",
    });
    formatters.set(timeZone, format);
  }
  return format;
}

export function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

const WEEKDAYS: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

export type ZonedParts = { year: number; month: number; day: number; hour: number; minute: number; second: number; weekday: number };

export function zonedParts(date: Date, timeZone: string): ZonedParts {
  const parts = Object.fromEntries(formatter(timeZone).formatToParts(date).map((part) => [part.type, part.value]));
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute),
    second: Number(parts.second),
    weekday: WEEKDAYS[parts.weekday] ?? 1,
  };
}

/** Versatz der Zeitzone zu UTC in ms für diesen Zeitpunkt (Berlin im Sommer: +2 h). */
export function timeZoneOffsetMs(date: Date, timeZone: string): number {
  const p = zonedParts(date, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/** Lokale Wanduhrzeit → UTC. Zweimal angenähert, damit Sommerzeitwechsel stimmen. */
export function zonedToUtc(year: number, month: number, day: number, hour: number, minute: number, timeZone: string): Date {
  const wall = Date.UTC(year, month - 1, day, hour, minute);
  let ts = wall - timeZoneOffsetMs(new Date(wall), timeZone);
  ts = wall - timeZoneOffsetMs(new Date(ts), timeZone);
  return new Date(ts);
}

export function parseClock(value: string): number {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return Number.NaN;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 24 || minutes > 59) return Number.NaN;
  return hours * 60 + minutes;
}

export function localMinutes(date: Date, timeZone: string): number {
  const p = zonedParts(date, timeZone);
  return p.hour * 60 + p.minute;
}

/** Lokales Datum k Tage nach dem lokalen Datum von `date`. */
function localDay(date: Date, timeZone: string, offsetDays: number) {
  const p = zonedParts(date, timeZone);
  const shifted = new Date(Date.UTC(p.year, p.month - 1, p.day + offsetDays));
  const weekday = shifted.getUTCDay() === 0 ? 7 : shifted.getUTCDay();
  return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1, day: shifted.getUTCDate(), weekday };
}

/** Fenster [from, to) eines lokalen Tages in UTC — oder null, wenn kein Arbeitstag. */
export function businessWindow(date: Date, hours: BusinessHours, timeZone: string, offsetDays = 0): { start: Date; end: Date } | null {
  const day = localDay(date, timeZone, offsetDays);
  if (!hours.days.includes(day.weekday)) return null;
  const from = parseClock(hours.from);
  const to = parseClock(hours.to);
  if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) return null;
  return {
    start: zonedToUtc(day.year, day.month, day.day, Math.floor(from / 60), from % 60, timeZone),
    end: zonedToUtc(day.year, day.month, day.day, Math.floor(to / 60), to % 60, timeZone),
  };
}

export function isWithinBusinessHours(date: Date, hours: BusinessHours, timeZone: string): boolean {
  const window = businessWindow(date, hours, timeZone);
  return Boolean(window && date >= window.start && date < window.end);
}

/** Nächster Zeitpunkt ab `date` innerhalb der Geschäftszeiten (oder `date` selbst). */
export function nextBusinessTime(date: Date, hours: BusinessHours, timeZone: string): Date {
  for (let offset = 0; offset <= 14; offset++) {
    const window = businessWindow(date, hours, timeZone, offset);
    if (!window) continue;
    if (date < window.start) return window.start;
    if (date < window.end) return date;
  }
  return date;
}

/** Beginn der Geschäftszeit am nächsten Arbeitstag nach dem lokalen Tag von `date`. */
export function nextDayBusinessStart(date: Date, hours: BusinessHours, timeZone: string): Date {
  for (let offset = 1; offset <= 15; offset++) {
    const window = businessWindow(date, hours, timeZone, offset);
    if (window) return window.start;
  }
  return new Date(date.getTime() + DAY);
}

export function isQuietHours(date: Date, timeZone: string): boolean {
  const minutes = localMinutes(date, timeZone);
  return minutes >= QUIET_FROM_MINUTES || minutes < QUIET_TO_MINUTES;
}

/** Nächster Zeitpunkt außerhalb der Nachtruhe (22–7 Uhr). */
export function nextOutsideQuietHours(date: Date, timeZone: string): Date {
  if (!isQuietHours(date, timeZone)) return date;
  const minutes = localMinutes(date, timeZone);
  const day = localDay(date, timeZone, minutes >= QUIET_FROM_MINUTES ? 1 : 0);
  return zonedToUtc(day.year, day.month, day.day, QUIET_TO_MINUTES / 60, 0, timeZone);
}

export function startOfLocalDay(date: Date, timeZone: string): Date {
  const day = localDay(date, timeZone, 0);
  return zonedToUtc(day.year, day.month, day.day, 0, 0, timeZone);
}

/** Freier Text ist nur erlaubt, solange der Lead in den letzten 24 h geschrieben hat. */
export function isServiceWindowOpen(lastInboundAt: Date | null | undefined, now: Date = new Date()): boolean {
  return Boolean(lastInboundAt && now.getTime() < lastInboundAt.getTime() + SERVICE_WINDOW_MS);
}

export function addMinutes(date: Date, minutes: number): Date {
  return new Date(date.getTime() + minutes * MINUTE);
}

/** „TT.MM.JJ HH:MM Uhr“ in der Zeitzone des Setters. */
export function formatShort(date: Date, timeZone: string): string {
  const p = zonedParts(date, timeZone);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(p.day)}.${pad(p.month)}.${String(p.year).slice(2)} ${pad(p.hour)}:${pad(p.minute)} Uhr`;
}
