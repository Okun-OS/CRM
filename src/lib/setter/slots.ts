import { businessWindow, localMinutes, type BusinessHours } from "./time";

/**
 * Freie Termine aus belegten Zeiten (Leitfaden §7.11). Gebucht wird später
 * nur aus den Slots, die dem Lead angeboten wurden.
 */

export type Busy = { start: string | Date; end: string | Date };
export type Slot = { id: string; start: string; end: string; label: string };

export type SlotRules = {
  durationMinutes: number;
  bufferMinutes: number;
  leadTimeHours: number;
  businessHours: BusinessHours;
  slotsToOffer?: number;
  horizonDays?: number;
};

const MINUTE = 60_000;
const GRID = 30;

const labelFormat = new Map<string, { day: Intl.DateTimeFormat; time: Intl.DateTimeFormat }>();

function formats(timeZone: string) {
  let format = labelFormat.get(timeZone);
  if (!format) {
    format = {
      day: new Intl.DateTimeFormat("de-DE", { timeZone, weekday: "long", day: "numeric", month: "long" }),
      time: new Intl.DateTimeFormat("de-DE", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }),
    };
    labelFormat.set(timeZone, format);
  }
  return format;
}

/** „Dienstag, 14. Mai, 10:00–10:30 Uhr“ */
export function slotLabel(start: Date, end: Date, timeZone: string): string {
  const format = formats(timeZone);
  return `${format.day.format(start)}, ${format.time.format(start)}–${format.time.format(end)} Uhr`;
}

/** Für Vorlagen: „Dienstag, 14. Mai“ und „10:00 Uhr“. */
export function appointmentParts(start: Date, timeZone: string): { date: string; time: string } {
  const format = formats(timeZone);
  return { date: format.day.format(start), time: `${format.time.format(start)} Uhr` };
}

/** „Dienstag, 14. Mai, 10:00 Uhr“ — für einen bestehenden Termin. */
export function appointmentLabel(start: Date, timeZone: string): string {
  const format = formats(timeZone);
  return `${format.day.format(start)}, ${format.time.format(start)} Uhr`;
}

export function computeFreeSlots(input: {
  busy: Busy[];
  now: Date;
  rules: SlotRules;
  timeZone: string;
  /** Startzeiten, die nicht angeboten werden (z. B. der bisherige Termin). */
  excludeStarts?: (string | Date)[];
}): Slot[] {
  const { rules, timeZone, now } = input;
  const duration = rules.durationMinutes * MINUTE;
  const buffer = rules.bufferMinutes * MINUTE;
  const wanted = Math.max(1, rules.slotsToOffer ?? 3);
  const horizon = Math.max(0, rules.horizonDays ?? 14);
  const earliest = now.getTime() + rules.leadTimeHours * 60 * MINUTE;
  const busy = input.busy.map((entry) => ({ start: new Date(entry.start).getTime(), end: new Date(entry.end).getTime() }));
  const excluded = new Set((input.excludeStarts ?? []).map((value) => new Date(value).getTime()));

  const perDay: number[][] = [];
  for (let offset = 0; offset <= horizon; offset++) {
    const window = businessWindow(now, rules.businessHours, timeZone, offset);
    if (!window) continue;
    let start = Math.max(window.start.getTime(), earliest);
    // Auf das 30-Minuten-Raster der lokalen Uhrzeit aufrunden.
    const startDate = new Date(Math.ceil(start / MINUTE) * MINUTE);
    const minutes = localMinutes(startDate, timeZone);
    const rounded = Math.ceil(minutes / GRID) * GRID;
    start = startDate.getTime() + (rounded - minutes) * MINUTE;
    const day: number[] = [];
    for (let slot = start; slot + duration <= window.end.getTime(); slot += GRID * MINUTE) {
      if (excluded.has(slot)) continue;
      const blocked = busy.some((entry) => entry.start < slot + duration + buffer && entry.end > slot - buffer);
      if (!blocked) day.push(slot);
    }
    if (day.length) perDay.push(day);
  }

  // Erst je Tag den ersten freien Slot (Alternativen auf verschiedene Tage verteilt), dann auffüllen.
  const chosen: number[] = [];
  for (const day of perDay) {
    if (chosen.length >= wanted) break;
    chosen.push(day[0]);
  }
  for (const slot of perDay.flat()) {
    if (chosen.length >= wanted) break;
    if (!chosen.includes(slot)) chosen.push(slot);
  }
  return chosen
    .sort((a, b) => a - b)
    .map((start, index) => ({
      id: `s${index + 1}`,
      start: new Date(start).toISOString(),
      end: new Date(start + duration).toISOString(),
      label: slotLabel(new Date(start), new Date(start + duration), timeZone),
    }));
}

/** Nummerierte Liste mit Frage — wird an die Nachricht angehängt. */
export function slotListText(slots: Slot[], address: "du" | "sie"): string {
  const lines = slots.map((slot, index) => `${index + 1}. ${slot.label}`);
  return `${lines.join("\n")}\n${address === "sie" ? "Welcher Termin passt Ihnen?" : "Welcher Termin passt dir?"}`;
}
