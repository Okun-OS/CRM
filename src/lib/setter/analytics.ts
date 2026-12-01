import { zonedParts, zonedToUtc } from "./time";

/**
 * Reine Rechenlogik der Setter-Auswertung (Leitfaden §9): Quoten, Mediane,
 * Kalenderwochen, Gesprächsergebnis, Phasen-Funnel und Formatierung — ohne
 * Datenbank, damit Server, Oberfläche und Tests dieselben Definitionen nutzen.
 *
 * Grundsatz: nur echte Gespräche, jede Quote mit Zähler und Nenner, kein Wert
 * ohne Datengrundlage (dann `null`), Zeitraum immer dabei.
 */

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** „Keine Antwort“: letzte Setter-Nachricht seit mehr als 72 Stunden unbeantwortet. */
export const NO_ANSWER_AFTER_MS = 72 * HOUR;
/** Wochenbericht montags ab 7 Uhr (Zeitzone des Setters). */
export const WEEKLY_REPORT_HOUR = 7;
/** Schwachstellenanalyse: Mindestanzahl Gespräche und erlaubter Zeitraum. */
export const WEAKNESS_MIN_CONVERSATIONS = 20;
export const WEAKNESS_MIN_DAYS = 7;
export const WEAKNESS_MAX_DAYS = 180;
export const WEAKNESS_DEFAULT_DAYS = 30;

/* ── Typen der Auswertung (so liefert sie auch die API aus) ───────────── */

export type SetterPeriod = { from: string; to: string };
/** Eine Anzahl — mit Zähler und Nenner, wenn sie sich auf eine Grundgesamtheit bezieht. */
export type SetterCount = { value: number; numerator?: number; denominator?: number };
/** Eine Quote: ohne Nenner kein Wert (`rate = null`). */
export type SetterRate = { numerator: number; denominator: number; rate: number | null };
/** Median in Millisekunden mit Stichprobengröße; ohne Stichprobe `null`. */
export type SetterMedian = { value: number | null; n: number };

export type SetterMetrics = {
  period: SetterPeriod;
  /** Kohorte: echte Gespräche, deren Erstnachricht im Zeitraum gesendet wurde. */
  conversations: number;
  leadsProcessed: SetterCount;
  touchpoints: SetterCount;
  speedToLead: SetterMedian;
  contactAttempts: SetterCount;
  deliveryRate: SetterRate;
  failed: SetterCount;
  replyRate: SetterRate;
  qualified: SetterCount;
  hotLeads: SetterCount;
  bookedAppointments: SetterCount;
  settingRate: SetterRate;
  appointmentRate: SetterRate;
  showRate: SetterRate;
  noShows: SetterCount;
  responseTime: SetterMedian;
};

export const CONVERSATION_OUTCOMES = ["opt_out", "booked", "handover", "closed", "no_answer", "active"] as const;
export type ConversationOutcome = (typeof CONVERSATION_OUTCOMES)[number];
export type EndedOutcome = Exclude<ConversationOutcome, "active">;

export const OUTCOME_LABELS: Record<ConversationOutcome, string> = {
  opt_out: "Opt-out",
  booked: "Gebucht",
  handover: "Übergabe",
  closed: "Geschlossen",
  no_answer: "Keine Antwort",
  active: "Aktiv",
};

export type FunnelEnded = Record<EndedOutcome, number> & { total: number };

export type SetterFunnelPhase = {
  key: string;
  label: string;
  /** Phase steht in der Setter-Definition (sonst nur aus dem Verlauf bekannt). */
  configured: boolean;
  /** Gespräche, die die Phase mindestens einmal erreicht haben. */
  reached: number;
  reachedRate: SetterRate;
  /** Median der Verweildauer bis zum nächsten Phasenwechsel (je Aufenthalt). */
  dwell: SetterMedian;
  /** In dieser Phase geendet, nach Ergebnis. */
  ended: FunnelEnded;
  /** Hier ohne Termin geendet / erreicht. */
  dropOff: SetterRate;
  /** Aktuell aktiv in dieser Phase. */
  active: number;
};

export type SetterFunnel = {
  period: SetterPeriod;
  conversations: number;
  phases: SetterFunnelPhase[];
  /** Gespräche ohne jede Phase (z. B. noch keine Antwort auf die Erstnachricht). */
  withoutPhase: { conversations: number; ended: FunnelEnded; active: number };
  outcomes: Record<ConversationOutcome, number>;
};

export type SetterFindingAction =
  | { type: "revise_template"; templateId: string }
  | { type: "edit_phases" | "edit_followups" | "edit_knowledge" };

export type SetterFinding = {
  id: string;
  kind: "reply_rate_low" | "template_reply_rate" | "phase_dropoff" | "opt_out_high" | "handover_high";
  title: string;
  /** Datengrundlage mit Zahlen. */
  basis: string;
  evidence: { numerator: number; denominator: number; rate: number; threshold: number; reference?: SetterRate };
  benefit: string;
  suggestions: string[];
  risks: string[];
  action?: SetterFindingAction;
};

export type SetterWeaknesses = {
  period: SetterPeriod;
  days: number;
  enoughData: boolean;
  minConversations: number;
  conversations: number;
  findings: SetterFinding[];
};

/* ── Statistik ────────────────────────────────────────────────────────── */

export function rate(numerator: number, denominator: number): SetterRate {
  return { numerator, denominator, rate: denominator > 0 ? numerator / denominator : null };
}

/** Median; bei gerader Anzahl der Mittelwert der beiden mittleren Werte. Leer → null. */
export function median(values: readonly number[]): number | null {
  const sorted = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

export function medianOf(values: readonly number[]): SetterMedian {
  const finite = values.filter((value) => Number.isFinite(value));
  return { value: median(finite), n: finite.length };
}

/* ── Kalenderwochen ───────────────────────────────────────────────────── */

/** ISO-8601-Kalenderwoche eines Kalenderdatums (Woche mit dem ersten Donnerstag = 1). */
export function isoWeek(year: number, month: number, day: number): { year: number; week: number } {
  const date = new Date(Date.UTC(year, month - 1, day));
  const weekday = (date.getUTCDay() + 6) % 7; // Montag = 0
  date.setUTCDate(date.getUTCDate() - weekday + 3); // Donnerstag derselben Woche
  const weekYear = date.getUTCFullYear();
  const firstThursday = new Date(Date.UTC(weekYear, 0, 4));
  firstThursday.setUTCDate(firstThursday.getUTCDate() - ((firstThursday.getUTCDay() + 6) % 7) + 3);
  return { year: weekYear, week: 1 + Math.round((date.getTime() - firstThursday.getTime()) / (7 * DAY)) };
}

export type LocalDate = { year: number; month: number; day: number };

function shiftLocalDate(date: LocalDate, days: number): LocalDate {
  const shifted = new Date(Date.UTC(date.year, date.month - 1, date.day + days));
  return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1, day: shifted.getUTCDate() };
}

export type WeekWindow = {
  /** Montag 00:00 lokal der Vorwoche (UTC). */
  from: Date;
  /** Montag 00:00 lokal der laufenden Woche (UTC), exklusiv. */
  to: Date;
  firstDay: LocalDate;
  lastDay: LocalDate;
  year: number;
  week: number;
};

/**
 * Die abgeschlossene Vorwoche zu `now`: Montag 00:00 bis Montag 00:00 in der
 * Zeitzone des Setters — sommerzeitsicher (die Woche dauert dann 167 bzw. 169 h).
 */
export function previousWeekWindow(now: Date, timeZone: string): WeekWindow {
  const local = zonedParts(now, timeZone);
  const thisMonday = shiftLocalDate(local, -(local.weekday - 1));
  const firstDay = shiftLocalDate(thisMonday, -7);
  const lastDay = shiftLocalDate(thisMonday, -1);
  const { year, week } = isoWeek(firstDay.year, firstDay.month, firstDay.day);
  return {
    from: zonedToUtc(firstDay.year, firstDay.month, firstDay.day, 0, 0, timeZone),
    to: zonedToUtc(thisMonday.year, thisMonday.month, thisMonday.day, 0, 0, timeZone),
    firstDay,
    lastDay,
    year,
    week,
  };
}

/** Wochenbericht fällig: Montag ab 7 Uhr lokal. */
export function isWeeklyReportDue(now: Date, timeZone: string): boolean {
  const local = zonedParts(now, timeZone);
  return local.weekday === 1 && local.hour >= WEEKLY_REPORT_HOUR;
}

export function weeklyReportDedupeKey(window: Pick<WeekWindow, "year" | "week">): string {
  return `setter-report:${window.year}-W${String(window.week).padStart(2, "0")}`;
}

/* ── Gespräche: Phasen, Ergebnis, Reaktionszeit ───────────────────────── */

export type PhaseEntry = { phase: string; at: Date | null };

function toDate(value: unknown): Date | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value !== "string" && typeof value !== "number") return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * Phasenverlauf lesen: `[{phase, at}]` in Reihenfolge, aufeinanderfolgende
 * gleiche Phasen zusammengefasst. Steht die aktuelle Phase nicht am Ende,
 * wird sie ohne Zeitpunkt angehängt — erfunden wird kein Zeitpunkt.
 */
export function normalizePhaseHistory(raw: unknown, currentPhase: string | null | undefined): PhaseEntry[] {
  const entries: PhaseEntry[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const phase = (item as { phase?: unknown }).phase;
      if (typeof phase !== "string" || !phase.trim()) continue;
      if (entries.length > 0 && entries[entries.length - 1].phase === phase) continue;
      entries.push({ phase, at: toDate((item as { at?: unknown }).at) });
    }
  }
  if (currentPhase && (entries.length === 0 || entries[entries.length - 1].phase !== currentPhase)) {
    entries.push({ phase: currentPhase, at: null });
  }
  return entries;
}

export type OutcomeInput = {
  optOutAt: Date | null;
  /** Setter-Termin des Leads: bestätigt, stattgefunden, nicht erschienen oder umgebucht. */
  booked: boolean;
  aiState: string;
  handoverReason: string | null;
  status: string;
  lastOutboundAt: Date | null;
  lastInboundAt: Date | null;
};

/** Ergebnis eines Gesprächs in fester Priorität (Leitfaden §9.2). */
export function conversationOutcome(input: OutcomeInput, now: Date): ConversationOutcome {
  if (input.optOutAt) return "opt_out";
  if (input.booked) return "booked";
  if (input.aiState === "PAUSED" && input.handoverReason) return "handover";
  if (input.status === "CLOSED") return "closed";
  if (
    input.lastOutboundAt &&
    (!input.lastInboundAt || input.lastInboundAt < input.lastOutboundAt) &&
    now.getTime() - input.lastOutboundAt.getTime() > NO_ANSWER_AFTER_MS
  ) {
    return "no_answer";
  }
  return "active";
}

/** Ausgehende Zwecke, die eine Antwort auf den Lead sind (KI oder Mensch). */
export const ANSWER_PURPOSES = ["reply", "manual", "handover", "booking_confirmation"] as const;

export type TimelineMessage = { direction: "IN" | "OUT"; purpose: string; sentAt: Date | null; createdAt: Date };

/**
 * Reaktionszeiten eines Gesprächs: von der ersten noch unbeantworteten
 * eingehenden Nachricht bis zur nächsten gesendeten Antwort. Mehrere schnell
 * aufeinanderfolgende Nachrichten des Leads ergeben einen Wert; noch
 * unbeantwortete Nachrichten zählen nicht.
 */
export function responseTimes(messages: readonly TimelineMessage[]): number[] {
  const timeline = messages
    .map((message) => ({ ...message, time: message.direction === "IN" ? (message.sentAt ?? message.createdAt) : message.sentAt }))
    .filter((message): message is typeof message & { time: Date } => message.time !== null)
    .sort((a, b) => a.time.getTime() - b.time.getTime());
  const result: number[] = [];
  let waitingSince: Date | null = null;
  for (const message of timeline) {
    if (message.direction === "IN") {
      waitingSince ??= message.time;
    } else if (waitingSince && (ANSWER_PURPOSES as readonly string[]).includes(message.purpose)) {
      result.push(message.time.getTime() - waitingSince.getTime());
      waitingSince = null;
    }
  }
  return result;
}

/* ── Funnel ───────────────────────────────────────────────────────────── */

export type FunnelConversation = { history: PhaseEntry[]; outcome: ConversationOutcome };
export type FunnelPhaseDefinition = { key: string; label: string; enabled?: boolean };

function emptyEnded(): FunnelEnded {
  return { opt_out: 0, booked: 0, handover: 0, closed: 0, no_answer: 0, total: 0 };
}

/**
 * Funnel je Phase in der Reihenfolge der Definition; Phasen, die nur im
 * Verlauf vorkommen, werden in der Reihenfolge ihres ersten Auftretens
 * angehängt. Ausgeschaltete Phasen erscheinen nur, wenn sie erreicht wurden.
 */
export function computeFunnel(
  conversations: readonly FunnelConversation[],
  definitionPhases: readonly FunnelPhaseDefinition[],
): Omit<SetterFunnel, "period"> {
  type Bucket = { reached: number; dwell: number[]; ended: FunnelEnded; active: number };
  const buckets = new Map<string, Bucket>();
  const unknownOrder: string[] = [];
  const configured = new Map(definitionPhases.map((phase) => [phase.key, phase]));
  const bucket = (key: string): Bucket => {
    let entry = buckets.get(key);
    if (!entry) {
      entry = { reached: 0, dwell: [], ended: emptyEnded(), active: 0 };
      buckets.set(key, entry);
      if (!configured.has(key)) unknownOrder.push(key);
    }
    return entry;
  };

  const withoutPhase = { conversations: 0, ended: emptyEnded(), active: 0 };
  const outcomes = Object.fromEntries(CONVERSATION_OUTCOMES.map((outcome) => [outcome, 0])) as Record<ConversationOutcome, number>;

  for (const conversation of conversations) {
    outcomes[conversation.outcome] += 1;
    const { history } = conversation;
    for (const key of new Set(history.map((entry) => entry.phase))) bucket(key).reached += 1;
    for (let index = 0; index + 1 < history.length; index++) {
      const current = history[index];
      const next = history[index + 1];
      if (current.at && next.at) bucket(current.phase).dwell.push(Math.max(0, next.at.getTime() - current.at.getTime()));
    }

    const last = history[history.length - 1];
    const target = last ? bucket(last.phase) : withoutPhase;
    if (!last) withoutPhase.conversations += 1;
    if (conversation.outcome === "active") {
      target.active += 1;
    } else {
      target.ended[conversation.outcome] += 1;
      target.ended.total += 1;
    }
  }

  const total = conversations.length;
  const keys = [
    ...definitionPhases.filter((phase) => phase.enabled !== false || buckets.has(phase.key)).map((phase) => phase.key),
    ...unknownOrder,
  ];
  const phases: SetterFunnelPhase[] = keys.map((key) => {
    const stats = buckets.get(key) ?? { reached: 0, dwell: [], ended: emptyEnded(), active: 0 };
    return {
      key,
      label: configured.get(key)?.label ?? key,
      configured: configured.has(key),
      reached: stats.reached,
      reachedRate: rate(stats.reached, total),
      dwell: medianOf(stats.dwell),
      ended: stats.ended,
      dropOff: rate(stats.ended.total - stats.ended.booked, stats.reached),
      active: stats.active,
    };
  });

  return { conversations: total, phases, withoutPhase, outcomes };
}

/* ── Formatierung (Deutsch) ───────────────────────────────────────────── */

const numberFormat = new Intl.NumberFormat("de-DE");
const percentFormat = new Intl.NumberFormat("de-DE", { maximumFractionDigits: 1 });

export function formatCount(value: number): string {
  return numberFormat.format(value);
}

/** „42,5 %“ — ohne Wert „keine Daten“. */
export function formatPercent(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "keine Daten";
  return `${percentFormat.format(value * 100)} %`;
}

/** Dauer in Worten: „45 Sek.“, „12 Min.“, „3 Std. 5 Min.“, „2 Tg. 4 Std.“ */
export function formatDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "keine Daten";
  const value = Math.max(0, ms);
  if (value < MINUTE) return `${Math.round(value / SECOND)} Sek.`;
  const minutes = Math.round(value / MINUTE);
  if (minutes < 60) return `${minutes} Min.`;
  if (minutes < 24 * 60) {
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    return rest ? `${hours} Std. ${rest} Min.` : `${hours} Std.`;
  }
  const hours = Math.round(value / HOUR);
  const days = Math.floor(hours / 24);
  const rest = hours % 24;
  return rest ? `${days} Tg. ${rest} Std.` : `${days} Tg.`;
}

/** „50 % (6/12)“ */
export function formatRate(value: SetterRate): string {
  if (value.rate === null) return `keine Daten (0/0)`;
  return `${formatPercent(value.rate)} (${formatCount(value.numerator)}/${formatCount(value.denominator)})`;
}

/** „2 Min. (Median, n = 12)“ */
export function formatMedian(value: SetterMedian): string {
  if (value.value === null) return "keine Daten";
  return `${formatDuration(value.value)} (Median, n = ${formatCount(value.n)})`;
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** „Mo 19.10.–So 25.10.2026“ bzw. über den Jahreswechsel „Mo 28.12.2026–So 03.01.2027“. */
export function formatWeekRange(first: LocalDate, last: LocalDate): string {
  const head = `Mo ${pad(first.day)}.${pad(first.month)}.${first.year === last.year ? "" : first.year}`;
  return `${head}–So ${pad(last.day)}.${pad(last.month)}.${last.year}`;
}

/** Titel und Text des Wochenberichts (Leitfaden §9.3). */
export function weeklyReportMessage(metrics: SetterMetrics, window: WeekWindow, timeZone: string): { title: string; body: string } {
  const count = (value: SetterCount) =>
    value.denominator !== undefined ? `${formatCount(value.value)}/${formatCount(value.denominator)}` : formatCount(value.value);
  const parts = [
    `Zeitraum ${formatWeekRange(window.firstDay, window.lastDay)} (${timeZone})`,
    `Bearbeitete Leads: ${formatCount(metrics.leadsProcessed.value)}`,
    `Touchpoints: ${formatCount(metrics.touchpoints.value)}`,
    `Speed-to-Lead: ${formatMedian(metrics.speedToLead)}`,
    `Antwortquote: ${formatRate(metrics.replyRate)}`,
    `Qualifiziert: ${count(metrics.qualified)}`,
    `Hot Leads: ${count(metrics.hotLeads)}`,
    `Gebuchte Termine: ${count(metrics.bookedAppointments)}`,
    `Setting-Rate: ${formatRate(metrics.settingRate)}`,
    `Show-Rate: ${formatRate(metrics.showRate)}`,
    `No-Shows: ${formatCount(metrics.noShows.value)}`,
    `Reaktionszeit: ${formatMedian(metrics.responseTime)}`,
  ];
  return { title: `KI-Setter Wochenbericht KW ${window.week}/${window.year}`, body: parts.join(" · ") };
}

/** Kurzform eines Übergabegrunds zum Gruppieren („Buchung nicht möglich: …“ → „Buchung nicht möglich“). */
export function handoverReasonGroup(reason: string): string {
  const head = reason.split(/[:(–]/)[0]?.trim() ?? "";
  const text = head || reason.trim();
  return text.length > 80 ? `${text.slice(0, 79)}…` : text;
}
