import { describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import type { MeetingStatus, WaAiState, WaMessageStatus } from "@/generated/prisma/enums";
import type { Prisma } from "@/generated/prisma/client";
import {
  computeFunnel,
  conversationOutcome,
  formatDuration,
  formatPercent,
  isWeeklyReportDue,
  isoWeek,
  median,
  medianOf,
  normalizePhaseHistory,
  previousWeekWindow,
  rate,
  responseTimes,
  weeklyReportDedupeKey,
  weeklyReportMessage,
} from "@/lib/setter/analytics";
import {
  clampWeaknessDays,
  parsePeriodQuery,
  parseWeaknessQuery,
  runWeeklySetterReports,
  setterFunnel,
  setterMetrics,
  setterWeaknesses,
} from "@/server/setter/analytics";
import { addMember, createTestOrganization } from "./setup/factories";

/**
 * Auswertung des WhatsApp-Setters (Leitfaden §9): Kennzahlen, Funnel,
 * Schwachstellen, Wochenbericht. Jede Zahl wird gegen Datensätze geprüft, die
 * der Test selbst anlegt — Simulationen dürfen nirgends mitzählen.
 */

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const TZ = "Europe/Berlin";
const plus = (date: Date, ms: number) => new Date(date.getTime() + ms);
const iso = (date: Date) => date.toISOString();
/** Geschützte Leerzeichen (vor „%“) für Textvergleiche vereinheitlichen. */
const plain = (text: string) => text.replace(/ /g, " ");

/* ── Testdaten ───────────────────────────────────────────────────────── */

let phoneCounter = 0;

async function lead(organizationId: string, data: { createdAt?: Date; qualificationStatus?: string } = {}) {
  return prisma.lead.create({ data: { organizationId, status: "new", firstName: "Test", ...data } });
}

async function conversation(organizationId: string, data: Partial<Prisma.WaConversationUncheckedCreateInput> = {}) {
  phoneCounter += 1;
  return prisma.waConversation.create({
    data: { organizationId, phone: `+49151${String(Date.now() % 1_000_000).padStart(6, "0")}${phoneCounter}`, source: "meta", ...data },
  });
}

type Msg = {
  purpose: string;
  direction?: "IN" | "OUT";
  status?: WaMessageStatus;
  sentAt?: Date | null;
  createdAt?: Date;
  scheduledFor?: Date;
  deliveredAt?: Date;
  readAt?: Date;
  templateId?: string;
  isSimulation?: boolean;
};

async function messages(organizationId: string, conversationId: string, list: Msg[]) {
  await prisma.waMessage.createMany({
    data: list.map((message) => {
      const inbound = message.purpose === "inbound";
      const sentAt = message.sentAt === undefined ? null : message.sentAt;
      return {
        organizationId,
        conversationId,
        direction: message.direction ?? (inbound ? "IN" : "OUT"),
        author: inbound ? "lead" : message.purpose === "manual" ? "user" : "ai",
        body: inbound ? "Antwort" : "Nachricht",
        kind: message.templateId ? "template" : "text",
        purpose: message.purpose,
        status: message.status ?? (inbound ? "DELIVERED" : "SENT"),
        sentAt,
        createdAt: message.createdAt ?? sentAt ?? message.scheduledFor ?? new Date(),
        scheduledFor: message.scheduledFor,
        deliveredAt: message.deliveredAt,
        readAt: message.readAt,
        templateId: message.templateId,
        isSimulation: message.isSimulation ?? false,
      };
    }),
  });
}

async function meeting(organizationId: string, leadId: string, status: MeetingStatus, bookedBy: string | null = "setter") {
  const startAt = new Date("2026-11-15T09:00:00Z");
  return prisma.meeting.create({
    data: { organizationId, title: "Termin", startAt, endAt: plus(startAt, 30 * MIN), status, leadId, bookedBy },
  });
}

async function template(organizationId: string, name: string) {
  return prisma.waTemplate.create({
    data: {
      organizationId,
      name,
      baseName: name,
      category: "marketing",
      purpose: "first_message",
      body: "Hallo {{vorname}}, danke für deine Anfrage!",
      status: "APPROVED",
    },
  });
}

const history = (...entries: [string, Date][]) => entries.map(([phase, at]) => ({ phase, at: at.toISOString() }));

/* ── Reine Logik ─────────────────────────────────────────────────────── */

describe("Setter-Auswertung: reine Logik", () => {
  it("rechnet Median und Quote ohne erfundene Werte", () => {
    expect(median([])).toBeNull();
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([5, Number.NaN, 1])).toBe(3);
    expect(medianOf([])).toEqual({ value: null, n: 0 });
    expect(medianOf([10, 20, 30])).toEqual({ value: 20, n: 3 });
    expect(rate(0, 0)).toEqual({ numerator: 0, denominator: 0, rate: null });
    expect(rate(1, 4)).toEqual({ numerator: 1, denominator: 4, rate: 0.25 });
  });

  it("bestimmt die ISO-Kalenderwoche auch über den Jahreswechsel", () => {
    expect(isoWeek(2026, 1, 1)).toEqual({ year: 2026, week: 1 });
    expect(isoWeek(2026, 5, 11)).toEqual({ year: 2026, week: 20 });
    expect(isoWeek(2026, 12, 31)).toEqual({ year: 2026, week: 53 });
    expect(isoWeek(2027, 1, 1)).toEqual({ year: 2026, week: 53 });
    expect(isoWeek(2027, 1, 4)).toEqual({ year: 2027, week: 1 });
    expect(isoWeek(2024, 12, 30)).toEqual({ year: 2025, week: 1 });
    expect(isoWeek(2021, 1, 3)).toEqual({ year: 2020, week: 53 });
  });

  it("nimmt die Vorwoche Montag bis Montag lokal — auch beim Wechsel der Sommerzeit", () => {
    // Ende der Sommerzeit am 25.10.2026: Die Woche hat 169 Stunden.
    const autumn = previousWeekWindow(new Date("2026-10-26T06:00:00Z"), TZ);
    expect(iso(autumn.from)).toBe("2026-10-18T22:00:00.000Z");
    expect(iso(autumn.to)).toBe("2026-10-25T23:00:00.000Z");
    expect(autumn.to.getTime() - autumn.from.getTime()).toBe(169 * HOUR);
    expect({ year: autumn.year, week: autumn.week }).toEqual({ year: 2026, week: 43 });
    // Beginn der Sommerzeit am 28.03.2027: 167 Stunden.
    const spring = previousWeekWindow(new Date("2027-03-29T05:00:00Z"), TZ);
    expect(iso(spring.from)).toBe("2027-03-21T23:00:00.000Z");
    expect(iso(spring.to)).toBe("2027-03-28T22:00:00.000Z");
    expect(spring.to.getTime() - spring.from.getTime()).toBe(167 * HOUR);
    expect(spring.week).toBe(12);
    // Über den Jahreswechsel: KW 53/2026
    const newYear = previousWeekWindow(new Date("2027-01-04T08:00:00Z"), TZ);
    expect({ year: newYear.year, week: newYear.week }).toEqual({ year: 2026, week: 53 });
    expect(weeklyReportDedupeKey(newYear)).toBe("setter-report:2026-W53");
    expect(weeklyReportDedupeKey({ year: 2027, week: 5 })).toBe("setter-report:2027-W05");
  });

  it("ist nur montags ab 7 Uhr in der Zeitzone des Setters fällig", () => {
    expect(isWeeklyReportDue(new Date("2026-10-26T05:59:00Z"), TZ)).toBe(false); // Mo 06:59
    expect(isWeeklyReportDue(new Date("2026-10-26T06:00:00Z"), TZ)).toBe(true); // Mo 07:00
    expect(isWeeklyReportDue(new Date("2026-10-26T22:30:00Z"), TZ)).toBe(true); // Mo 23:30
    expect(isWeeklyReportDue(new Date("2026-10-26T23:00:00Z"), TZ)).toBe(false); // Di 00:00
    expect(isWeeklyReportDue(new Date("2026-10-25T08:00:00Z"), TZ)).toBe(false); // So
    // Sommerzeit: Mo 07:00 = 05:00 UTC
    expect(isWeeklyReportDue(new Date("2027-03-29T04:59:00Z"), TZ)).toBe(false);
    expect(isWeeklyReportDue(new Date("2027-03-29T05:00:00Z"), TZ)).toBe(true);
    expect(isWeeklyReportDue(new Date("2026-10-26T06:00:00Z"), "America/New_York")).toBe(false); // Mo 02:00 EDT
  });

  it("liest den Phasenverlauf und erfindet keine Zeitpunkte", () => {
    const t = new Date("2026-11-03T10:00:00Z");
    expect(
      normalizePhaseHistory(
        [{ phase: "greeting", at: iso(t) }, { phase: "greeting", at: iso(plus(t, MIN)) }, { bad: true }, { phase: "needs", at: "kaputt" }],
        "qualification",
      ),
    ).toEqual([
      { phase: "greeting", at: t },
      { phase: "needs", at: null },
      { phase: "qualification", at: null },
    ]);
    expect(normalizePhaseHistory(null, "greeting")).toEqual([{ phase: "greeting", at: null }]);
    expect(normalizePhaseHistory("kein Array", null)).toEqual([]);
  });

  it("bestimmt das Ergebnis in fester Priorität", () => {
    const now = new Date("2026-11-20T12:00:00Z");
    const base = {
      optOutAt: null,
      booked: false,
      aiState: "ACTIVE",
      handoverReason: null,
      status: "OPEN",
      lastOutboundAt: null,
      lastInboundAt: null,
    };
    expect(conversationOutcome({ ...base, optOutAt: now, booked: true, aiState: "STOPPED" }, now)).toBe("opt_out");
    expect(conversationOutcome({ ...base, booked: true, aiState: "PAUSED", handoverReason: "x" }, now)).toBe("booked");
    expect(conversationOutcome({ ...base, aiState: "PAUSED", handoverReason: "x", status: "CLOSED" }, now)).toBe("handover");
    expect(conversationOutcome({ ...base, aiState: "PAUSED", handoverReason: null }, now)).toBe("active");
    expect(conversationOutcome({ ...base, status: "CLOSED" }, now)).toBe("closed");
    expect(conversationOutcome({ ...base, lastOutboundAt: plus(now, -73 * HOUR) }, now)).toBe("no_answer");
    expect(conversationOutcome({ ...base, lastOutboundAt: plus(now, -71 * HOUR) }, now)).toBe("active");
    expect(conversationOutcome({ ...base, lastOutboundAt: plus(now, -100 * HOUR), lastInboundAt: plus(now, -90 * HOUR) }, now)).toBe(
      "active",
    );
  });

  it("misst die Reaktionszeit ab der ersten unbeantworteten Nachricht", () => {
    const t = new Date("2026-11-03T10:00:00Z");
    const msg = (direction: "IN" | "OUT", purpose: string, offset: number | null) => ({
      direction,
      purpose,
      sentAt: offset === null ? null : plus(t, offset),
      createdAt: plus(t, offset ?? 0),
    });
    expect(
      responseTimes([
        msg("OUT", "first_message", 0),
        msg("IN", "inbound", 10 * MIN),
        msg("IN", "inbound", 11 * MIN),
        msg("OUT", "reply", 13 * MIN), // 3 Min. ab der ersten
        msg("IN", "inbound", 20 * MIN),
        msg("OUT", "followup", 25 * MIN), // keine Antwort
        msg("OUT", "reply", null), // nicht gesendet
        msg("OUT", "manual", 40 * MIN), // 20 Min.
        msg("IN", "inbound", 50 * MIN), // noch offen
      ]),
    ).toEqual([3 * MIN, 20 * MIN]);
  });

  it("baut den Funnel in der Reihenfolge der Definition", () => {
    const t = new Date("2026-11-03T10:00:00Z");
    const funnel = computeFunnel(
      [
        { history: [{ phase: "a", at: t }, { phase: "x", at: plus(t, HOUR) }], outcome: "no_answer" },
        { history: [{ phase: "a", at: t }, { phase: "b", at: null }], outcome: "active" },
        { history: [], outcome: "closed" },
      ],
      [
        { key: "a", label: "A" },
        { key: "off", label: "Aus", enabled: false },
        { key: "b", label: "B" },
        { key: "c", label: "C" },
      ],
    );
    expect(funnel.phases.map((phase) => [phase.key, phase.label, phase.configured, phase.reached])).toEqual([
      ["a", "A", true, 2],
      ["b", "B", true, 1],
      ["c", "C", true, 0],
      ["x", "x", false, 1],
    ]);
    // Ohne Zeitpunkt der Folgephase keine Verweildauer
    expect(funnel.phases[0].dwell).toEqual({ value: HOUR, n: 1 });
    expect(funnel.phases[3].ended).toMatchObject({ no_answer: 1, total: 1 });
    expect(funnel.phases[3].dropOff).toEqual({ numerator: 1, denominator: 1, rate: 1 });
    expect(funnel.phases[1].active).toBe(1);
    expect(funnel.withoutPhase).toMatchObject({ conversations: 1, active: 0, ended: { closed: 1, total: 1 } });
  });

  it("formatiert Dauern und Quoten auf Deutsch", () => {
    expect(formatDuration(45 * 1000)).toBe("45 Sek.");
    expect(formatDuration(12 * MIN)).toBe("12 Min.");
    expect(formatDuration(3 * HOUR + 5 * MIN)).toBe("3 Std. 5 Min.");
    expect(formatDuration(2 * HOUR)).toBe("2 Std.");
    expect(formatDuration(2 * DAY + 4 * HOUR)).toBe("2 Tg. 4 Std.");
    expect(formatDuration(null)).toBe("keine Daten");
    expect(plain(formatPercent(0.4))).toBe("40 %");
    expect(plain(formatPercent(2 / 11))).toBe("18,2 %");
    expect(formatPercent(null)).toBe("keine Daten");
  });

  it("prüft die Abfrageparameter der API", () => {
    const now = new Date("2026-11-30T12:00:00Z");
    const fallback = parsePeriodQuery(new URLSearchParams(), now);
    expect(iso(fallback.to)).toBe(iso(now));
    expect(fallback.to.getTime() - fallback.from.getTime()).toBe(30 * DAY);
    const given = parsePeriodQuery(new URLSearchParams({ from: "2026-11-01T00:00:00Z", to: "2026-11-08T00:00:00Z" }), now);
    expect([iso(given.from), iso(given.to)]).toEqual(["2026-11-01T00:00:00.000Z", "2026-11-08T00:00:00.000Z"]);
    expect(() => parsePeriodQuery(new URLSearchParams({ from: "kein Datum" }), now)).toThrow();
    expect(() => parsePeriodQuery(new URLSearchParams({ from: "2026-11-08T00:00:00Z", to: "2026-11-01T00:00:00Z" }), now)).toThrow(
      /Zeitraum ist leer/,
    );
    expect(() => parsePeriodQuery(new URLSearchParams({ from: "2024-01-01T00:00:00Z" }), now)).toThrow(/366 Tage/);
    expect(parseWeaknessQuery(new URLSearchParams())).toEqual({ days: 30 });
    expect(parseWeaknessQuery(new URLSearchParams({ days: "90" }))).toEqual({ days: 90 });
    expect(() => parseWeaknessQuery(new URLSearchParams({ days: "6" }))).toThrow();
    expect(() => parseWeaknessQuery(new URLSearchParams({ days: "181" }))).toThrow();
    expect([clampWeaknessDays(3), clampWeaknessDays(500), clampWeaknessDays(undefined)]).toEqual([7, 180, 30]);
  });
});

/* ── Kennzahlen ──────────────────────────────────────────────────────── */

describe("Setter-Kennzahlen (§9.1)", () => {
  const from = new Date("2026-11-02T00:00:00Z");
  const to = new Date("2026-11-09T00:00:00Z");
  const T = new Date("2026-11-03T10:00:00Z");

  it("rechnet jede Kennzahl mit Zähler und Nenner — ohne Simulationen", async () => {
    const { organization } = await createTestOrganization();
    const org = organization.id;
    const ta = await template(org, "erstnachricht_a");

    // C1: qualifiziert, Setter-Termin bestätigt; zwei Antworten (2 und 10 Min.)
    const l1 = await lead(org, { createdAt: T, qualificationStatus: "qualified" });
    const c1 = await conversation(org, { leadId: l1.id, createdAt: plus(T, 2 * MIN), phase: "appointment" });
    await messages(org, c1.id, [
      { purpose: "first_message", sentAt: plus(T, 2 * MIN), status: "DELIVERED", deliveredAt: plus(T, 3 * MIN), templateId: ta.id },
      { purpose: "inbound", sentAt: plus(T, 10 * MIN) },
      { purpose: "reply", sentAt: plus(T, 12 * MIN) },
      { purpose: "inbound", sentAt: plus(T, 20 * MIN) },
      { purpose: "inbound", sentAt: plus(T, 21 * MIN) },
      { purpose: "manual", sentAt: plus(T, 30 * MIN), status: "READ" },
    ]);
    await meeting(org, l1.id, "SCHEDULED");

    // C2: qualifiziert ohne Termin (nur ein abgesagter vom Team) → Hot Lead
    const l2 = await lead(org, { createdAt: plus(T, HOUR), qualificationStatus: "qualified" });
    const c2 = await conversation(org, { leadId: l2.id, createdAt: plus(T, HOUR) });
    await messages(org, c2.id, [
      { purpose: "first_message", sentAt: plus(T, HOUR + 4 * MIN), status: "READ", templateId: ta.id },
      { purpose: "inbound", sentAt: plus(T, 2 * HOUR) },
      { purpose: "reply", sentAt: plus(T, 2 * HOUR + MIN) },
      { purpose: "reply", status: "QUEUED", createdAt: plus(T, 3 * HOUR) },
      { purpose: "followup", status: "CANCELLED", scheduledFor: plus(T, DAY) },
      { purpose: "followup", status: "BLOCKED", scheduledFor: plus(T, 2 * DAY) },
    ]);
    await meeting(org, l2.id, "CANCELLED", "user");

    // C3: keine Antwort, Follow-up vor der Übertragung fehlgeschlagen; nur umgebuchter Termin
    const l3 = await lead(org, { createdAt: plus(T, 2 * HOUR), qualificationStatus: "unknown" });
    const c3 = await conversation(org, { leadId: l3.id, createdAt: plus(T, 2 * HOUR) });
    await messages(org, c3.id, [
      { purpose: "first_message", sentAt: plus(T, 2 * HOUR + 6 * MIN), status: "SENT", templateId: ta.id },
      { purpose: "followup", status: "FAILED", sentAt: null, scheduledFor: plus(T, DAY), createdAt: plus(T, 2 * HOUR + 6 * MIN) },
    ]);
    await meeting(org, l3.id, "RESCHEDULED");

    // C4: qualifiziert, ein Termin stattgefunden, einer nicht erschienen
    const l4 = await lead(org, { createdAt: plus(T, 3 * HOUR), qualificationStatus: "qualified" });
    const c4 = await conversation(org, { leadId: l4.id, createdAt: plus(T, 3 * HOUR) });
    await messages(org, c4.id, [
      { purpose: "first_message", sentAt: plus(T, 3 * HOUR + 8 * MIN), status: "DELIVERED", templateId: ta.id },
      { purpose: "inbound", sentAt: plus(T, 4 * HOUR) },
      { purpose: "booking_confirmation", sentAt: plus(T, 4 * HOUR + 5 * MIN) },
    ]);
    await meeting(org, l4.id, "COMPLETED");
    await meeting(org, l4.id, "NO_SHOW");

    // C5: qualifiziert, aber Opt-out → kein Hot Lead
    const l5 = await lead(org, { createdAt: plus(T, 4 * HOUR), qualificationStatus: "qualified" });
    const c5 = await conversation(org, {
      leadId: l5.id,
      createdAt: plus(T, 4 * HOUR),
      optOutAt: plus(T, 5 * HOUR),
      aiState: "STOPPED",
    });
    await messages(org, c5.id, [
      { purpose: "first_message", sentAt: plus(T, 4 * HOUR + 10 * MIN), status: "DELIVERED", templateId: ta.id },
      { purpose: "inbound", sentAt: plus(T, 5 * HOUR) },
    ]);

    // C6: Erstnachricht vor dem Zeitraum (nicht in der Kohorte), Follow-up im Zeitraum
    const l6 = await lead(org, { createdAt: new Date("2026-10-20T09:00:00Z"), qualificationStatus: "qualified" });
    const c6 = await conversation(org, { leadId: l6.id, createdAt: new Date("2026-10-20T09:00:00Z") });
    await messages(org, c6.id, [
      { purpose: "first_message", sentAt: new Date("2026-10-20T10:00:00Z"), status: "DELIVERED", templateId: ta.id },
      { purpose: "followup", sentAt: plus(T, DAY), status: "SENT" },
    ]);
    await meeting(org, l6.id, "SCHEDULED");

    // C7: Simulation — zählt nirgends
    const l7 = await lead(org, { createdAt: T, qualificationStatus: "qualified" });
    const c7 = await conversation(org, { leadId: l7.id, createdAt: T, isSimulation: true });
    await messages(org, c7.id, [
      { purpose: "first_message", sentAt: plus(T, HOUR), status: "DELIVERED", isSimulation: true },
      { purpose: "inbound", sentAt: plus(T, 2 * HOUR), isSimulation: true },
      { purpose: "reply", sentAt: plus(T, 2 * HOUR + MIN), isSimulation: true },
      { purpose: "followup", status: "FAILED", sentAt: plus(T, 3 * HOUR), isSimulation: true },
    ]);
    await meeting(org, l7.id, "COMPLETED");

    // C8: Erstnachricht nach dem Zeitraum
    const l8 = await lead(org, { createdAt: new Date("2026-11-10T09:00:00Z") });
    const c8 = await conversation(org, { leadId: l8.id, createdAt: new Date("2026-11-10T09:00:00Z") });
    await messages(org, c8.id, [{ purpose: "first_message", sentAt: new Date("2026-11-10T10:00:00Z"), status: "DELIVERED" }]);

    const metrics = await setterMetrics(org, { from, to });

    expect(metrics.period).toEqual({ from: iso(from), to: iso(to) });
    expect(metrics.conversations).toBe(5);
    expect(metrics.leadsProcessed).toEqual({ value: 5 });
    // C1: 3, C2: 2, C3: 1, C4: 2, C5: 1, C6: 1 (Follow-up) — nichts Ungesendetes, keine Simulation
    expect(metrics.touchpoints).toEqual({ value: 10 });
    // 2, 4, 6, 8, 10 Minuten
    expect(metrics.speedToLead).toEqual({ value: 6 * MIN, n: 5 });
    // Erstnachrichten C1–C5, Follow-up C3 (fehlgeschlagen), Follow-up C6
    expect(metrics.contactAttempts).toEqual({ value: 7 });
    expect(metrics.deliveryRate).toEqual(rate(4, 7));
    expect(metrics.failed).toEqual({ value: 1, numerator: 1, denominator: 7 });
    expect(metrics.replyRate).toEqual(rate(4, 5));
    expect(metrics.qualified).toEqual({ value: 4, numerator: 4, denominator: 5 });
    expect(metrics.hotLeads).toEqual({ value: 1, numerator: 1, denominator: 4 });
    expect(metrics.bookedAppointments).toEqual({ value: 2, numerator: 2, denominator: 5 });
    expect(metrics.settingRate).toEqual(rate(2, 5));
    expect(metrics.appointmentRate).toEqual(rate(2, 4));
    expect(metrics.showRate).toEqual(rate(1, 2));
    expect(metrics.noShows).toEqual({ value: 1, numerator: 1, denominator: 2 });
    // C1: 2 und 10 Min., C2: 1 Min., C4: 5 Min. → Median 3,5 Min.
    expect(metrics.responseTime).toEqual({ value: 3.5 * MIN, n: 4 });
  });

  it("liefert ohne Daten Nullen und keine Quoten", async () => {
    const { organization } = await createTestOrganization();
    const metrics = await setterMetrics(organization.id, { from, to });
    expect(metrics.conversations).toBe(0);
    expect(metrics.touchpoints).toEqual({ value: 0 });
    expect(metrics.replyRate).toEqual({ numerator: 0, denominator: 0, rate: null });
    expect(metrics.deliveryRate.rate).toBeNull();
    expect(metrics.showRate.rate).toBeNull();
    expect(metrics.speedToLead).toEqual({ value: null, n: 0 });
    expect(metrics.responseTime).toEqual({ value: null, n: 0 });
  });
});

/* ── Funnel ──────────────────────────────────────────────────────────── */

describe("Setter-Funnel (§9.2)", () => {
  it("zählt je Phase erreicht, Verweildauer, Ergebnis und aktuell aktiv", async () => {
    const { organization } = await createTestOrganization();
    const org = organization.id;
    const phases = (prefix: string) => [
      { key: "greeting", label: `${prefix}Begrüßung`, goal: "", enabled: true },
      { key: "needs", label: `${prefix}Bedarf`, goal: "", enabled: true },
      { key: "qualification", label: `${prefix}Qualifizierung`, goal: "", enabled: true },
      { key: "objections", label: `${prefix}Einwände`, goal: "", enabled: false },
      { key: "appointment", label: `${prefix}Termin`, goal: "", enabled: true },
      { key: "closing", label: `${prefix}Abschluss`, goal: "", enabled: true },
    ];
    // Der Entwurf hat andere Bezeichnungen — maßgeblich ist die freigegebene Version.
    const config = await prisma.setterConfig.create({
      data: { organizationId: org, status: "ACTIVE", draft: { phases: phases("Entwurf ") }, publishedVersionNo: 1 },
    });
    await prisma.setterConfigVersion.create({ data: { setterConfigId: config.id, versionNo: 1, definition: { phases: phases("") } } });

    const from = new Date("2026-11-02T00:00:00Z");
    const to = new Date("2026-11-09T00:00:00Z");
    const now = new Date("2026-11-20T12:00:00Z");
    const t0 = new Date("2026-11-03T10:00:00Z");
    const make = async (
      data: Partial<Prisma.WaConversationUncheckedCreateInput> & { phases?: [string, Date][] },
      meetingStatus?: MeetingStatus,
    ) => {
      const { phases: entries, ...rest } = data;
      const leadRow = await lead(org, { createdAt: t0 });
      const row = await conversation(org, {
        leadId: leadRow.id,
        createdAt: t0,
        ...rest,
        ...(entries ? { phaseHistory: history(...entries), phase: entries[entries.length - 1][0] } : {}),
      });
      if (meetingStatus) await meeting(org, leadRow.id, meetingStatus);
      return row;
    };

    // F1: gebucht, endet in „Termin“
    await make({ phases: [["greeting", t0], ["needs", plus(t0, HOUR)], ["appointment", plus(t0, 3 * HOUR)]] }, "SCHEDULED");
    // F2: Opt-out geht vor Übergabe
    await make({
      phases: [["greeting", t0], ["needs", plus(t0, 2 * HOUR)]],
      optOutAt: plus(t0, 3 * HOUR),
      aiState: "STOPPED" as WaAiState,
      handoverReason: "Beschwerde",
    });
    // F3: Übergabe geht vor geschlossen
    await make({
      phases: [["greeting", t0], ["needs", plus(t0, 30 * MIN)]],
      aiState: "PAUSED",
      handoverReason: "Fehlendes Wissen",
      status: "CLOSED",
    });
    // F4: geschlossen in „Begrüßung“
    await make({ phases: [["greeting", t0]], status: "CLOSED" });
    // F5: Phase nur aus dem Verlauf bekannt; letzte Setter-Nachricht seit 100 h unbeantwortet
    const f5 = await make({ phases: [["greeting", t0], ["legacy", plus(t0, 4 * HOUR)]] });
    await messages(org, f5.id, [
      { purpose: "first_message", sentAt: t0 },
      { purpose: "inbound", sentAt: plus(t0, HOUR) },
      { purpose: "reply", sentAt: plus(now, -100 * HOUR) },
    ]);
    // F6: letzte Setter-Nachricht erst seit 10 h → aktiv
    const f6 = await make({ phases: [["greeting", t0], ["needs", plus(t0, HOUR)]] });
    await messages(org, f6.id, [{ purpose: "followup", sentAt: plus(now, -10 * HOUR) }]);
    // F7: ohne Phase, Lead hat zuletzt geschrieben → aktiv
    const f7 = await make({});
    await messages(org, f7.id, [
      { purpose: "first_message", sentAt: t0 },
      { purpose: "inbound", sentAt: plus(t0, HOUR) },
    ]);
    // F8: umgebuchter Setter-Termin zählt im Funnel als gebucht
    await make({ phases: [["appointment", t0], ["closing", plus(t0, DAY)]] }, "RESCHEDULED");
    // Nicht in der Kohorte: Simulation und Beginn vor dem Zeitraum
    await make({ phases: [["greeting", t0], ["needs", plus(t0, HOUR)]], isSimulation: true });
    await make({ phases: [["greeting", t0]], createdAt: new Date("2026-10-30T10:00:00Z"), status: "CLOSED" });

    const funnel = await setterFunnel(org, { from, to, now });

    expect(funnel.period).toEqual({ from: iso(from), to: iso(to) });
    expect(funnel.conversations).toBe(8);
    expect(funnel.outcomes).toEqual({ opt_out: 1, booked: 2, handover: 1, closed: 1, no_answer: 1, active: 2 });
    expect(funnel.phases.map((phase) => [phase.key, phase.label, phase.configured])).toEqual([
      ["greeting", "Begrüßung", true],
      ["needs", "Bedarf", true],
      ["qualification", "Qualifizierung", true],
      ["appointment", "Termin", true],
      ["closing", "Abschluss", true],
      ["legacy", "legacy", false],
    ]);
    const byKey = Object.fromEntries(funnel.phases.map((phase) => [phase.key, phase]));

    expect(byKey.greeting.reached).toBe(6);
    expect(byKey.greeting.reachedRate).toEqual(rate(6, 8));
    // 30 Min., 1 h, 1 h, 2 h, 4 h
    expect(byKey.greeting.dwell).toEqual({ value: HOUR, n: 5 });
    expect(byKey.greeting.ended).toEqual({ opt_out: 0, booked: 0, handover: 0, closed: 1, no_answer: 0, total: 1 });
    expect(byKey.greeting.active).toBe(0);

    expect(byKey.needs.reached).toBe(4);
    expect(byKey.needs.dwell).toEqual({ value: 2 * HOUR, n: 1 });
    expect(byKey.needs.ended).toEqual({ opt_out: 1, booked: 0, handover: 1, closed: 0, no_answer: 0, total: 2 });
    expect(byKey.needs.dropOff).toEqual(rate(2, 4));
    expect(byKey.needs.active).toBe(1);

    expect(byKey.qualification).toMatchObject({ reached: 0, dwell: { value: null, n: 0 }, active: 0 });

    expect(byKey.appointment.reached).toBe(2);
    expect(byKey.appointment.dwell).toEqual({ value: DAY, n: 1 });
    expect(byKey.appointment.ended).toMatchObject({ booked: 1, total: 1 });
    expect(byKey.appointment.dropOff).toEqual(rate(0, 2));

    expect(byKey.closing.ended).toMatchObject({ booked: 1, total: 1 });
    expect(byKey.closing.dwell).toEqual({ value: null, n: 0 });

    expect(byKey.legacy).toMatchObject({ reached: 1, ended: { no_answer: 1, total: 1 }, active: 0 });

    expect(funnel.withoutPhase).toEqual({
      conversations: 1,
      active: 1,
      ended: { opt_out: 0, booked: 0, handover: 0, closed: 0, no_answer: 0, total: 0 },
    });
  });
});

/* ── Schwachstellen ──────────────────────────────────────────────────── */

describe("Setter-Schwachstellen (§9.4)", () => {
  const now = new Date("2026-11-30T12:00:00Z");
  const sent = plus(now, -5 * DAY);

  type Seed = {
    count: number;
    templateId: string;
    replied?: boolean;
    phases: string[];
    optOut?: boolean;
    handoverReason?: string;
    booked?: boolean;
    recentOutbound?: boolean;
    firstSentAt?: Date;
  };

  async function seed(org: string, seeds: Seed[]) {
    for (const entry of seeds) {
      for (let index = 0; index < entry.count; index++) {
        const firstSentAt = entry.firstSentAt ?? sent;
        const leadRow = await lead(org, { createdAt: plus(firstSentAt, -MIN) });
        const row = await conversation(org, {
          leadId: leadRow.id,
          createdAt: plus(firstSentAt, -MIN),
          phase: entry.phases[entry.phases.length - 1],
          phaseHistory: history(...entry.phases.map((phase, position): [string, Date] => [phase, plus(firstSentAt, position * HOUR)])),
          ...(entry.optOut ? { optOutAt: plus(firstSentAt, HOUR), aiState: "STOPPED" as const } : {}),
          ...(entry.handoverReason ? { aiState: "PAUSED" as const, handoverReason: entry.handoverReason } : {}),
        });
        await messages(org, row.id, [
          { purpose: "first_message", sentAt: firstSentAt, status: "DELIVERED", templateId: entry.templateId },
          ...(entry.replied ? [{ purpose: "inbound", sentAt: plus(firstSentAt, 30 * MIN) }] : []),
          ...(entry.recentOutbound ? [{ purpose: "followup", sentAt: plus(now, -10 * HOUR) }] : []),
        ]);
        if (entry.booked) await meeting(org, leadRow.id, "SCHEDULED");
      }
    }
  }

  it("meldet alle Befunde mit Datengrundlage, Vorschlägen und Risiken", async () => {
    const { organization } = await createTestOrganization();
    const org = organization.id;
    const ta = await template(org, "erstnachricht_a");
    const tb = await template(org, "erstnachricht_b");
    await prisma.setterConfig.create({ data: { organizationId: org, status: "DRAFT", draft: { firstMessage: { templateId: ta.id } } } });

    await seed(org, [
      { count: 1, templateId: ta.id, replied: true, booked: true, phases: ["greeting", "needs", "appointment"] },
      { count: 3, templateId: ta.id, replied: true, optOut: true, phases: ["greeting", "needs"] },
      { count: 4, templateId: ta.id, handoverReason: "Fehlendes Wissen: Preisfrage", phases: ["greeting", "needs"] },
      { count: 2, templateId: ta.id, handoverReason: "Medien-Nachricht – bitte persönlich prüfen", phases: ["greeting", "needs"] },
      { count: 2, templateId: ta.id, phases: ["greeting"] },
      { count: 10, templateId: tb.id, phases: ["greeting"] },
    ]);
    // Simulationen mit Antworten dürfen die Quoten nicht verbessern.
    for (let index = 0; index < 3; index++) {
      const row = await conversation(org, { isSimulation: true, createdAt: sent });
      await messages(org, row.id, [
        { purpose: "first_message", sentAt: sent, templateId: tb.id, isSimulation: true },
        { purpose: "inbound", sentAt: plus(sent, MIN), isSimulation: true },
      ]);
    }

    const result = await setterWeaknesses(org, { days: 30, now });

    expect(result).toMatchObject({ days: 30, enoughData: true, conversations: 22, minConversations: 20 });
    expect(result.period).toEqual({ from: iso(plus(now, -30 * DAY)), to: iso(now) });
    expect(result.findings.map((finding) => finding.id)).toEqual([
      "reply_rate_low",
      `template_reply_rate:${tb.id}`,
      "phase_dropoff:greeting",
      "phase_dropoff:needs",
      "opt_out_high",
      "handover_high",
    ]);
    const byId = Object.fromEntries(result.findings.map((finding) => [finding.id, finding]));

    const low = byId.reply_rate_low;
    expect(low.evidence).toMatchObject({ numerator: 4, denominator: 22, threshold: 0.2 });
    expect(plain(low.basis)).toContain("4 von 22 Gesprächen (18,2 %)");
    expect(low.action).toEqual({ type: "revise_template", templateId: ta.id });

    const templateFinding = byId[`template_reply_rate:${tb.id}`];
    expect(templateFinding.title).toContain("erstnachricht_b");
    expect(templateFinding.evidence).toMatchObject({ numerator: 0, denominator: 10, rate: 0, reference: rate(4, 22) });
    expect(plain(templateFinding.basis)).toContain("0 % (0 von 10 Erstnachrichten)");
    expect(templateFinding.action).toEqual({ type: "revise_template", templateId: tb.id });
    // Vorlage A (4/12 = 33 %) liegt über 60 % des Durchschnitts
    expect(byId[`template_reply_rate:${ta.id}`]).toBeUndefined();

    expect(byId["phase_dropoff:greeting"].evidence).toMatchObject({ numerator: 12, denominator: 22 });
    expect(byId["phase_dropoff:needs"].evidence).toMatchObject({ numerator: 9, denominator: 10 });
    expect(byId["phase_dropoff:needs"].basis).toContain("Übergabe 6, Opt-out 3");
    expect(byId["phase_dropoff:needs"].title).toContain("„Bedarf“");
    expect(byId.opt_out_high.evidence).toMatchObject({ numerator: 3, denominator: 22, threshold: 0.1 });
    expect(byId.handover_high.evidence).toMatchObject({ numerator: 6, denominator: 22, threshold: 0.25 });
    expect(byId.handover_high.basis).toContain("Häufigste Gründe: Fehlendes Wissen (4), Medien-Nachricht (2)");

    for (const finding of result.findings) {
      expect(finding.title.length).toBeGreaterThan(0);
      expect(finding.benefit.length).toBeGreaterThan(0);
      expect(finding.suggestions.length).toBeGreaterThan(0);
      expect(finding.risks.length).toBeGreaterThan(0);
    }
  });

  it("hält die Schwellen genau ein und meldet zu wenig Daten", async () => {
    const { organization } = await createTestOrganization();
    const org = organization.id;
    const tc = await template(org, "erstnachricht_c");
    const td = await template(org, "erstnachricht_d");

    await seed(org, [
      // Vorlage D: 11 Erstnachrichten, 4 Antworten
      { count: 4, templateId: td.id, replied: true, booked: true, phases: ["greeting", "needs", "appointment"] },
      { count: 2, templateId: td.id, optOut: true, phases: ["greeting", "needs"] },
      { count: 1, templateId: td.id, handoverReason: "Kein freier Termin mehr verfügbar", phases: ["greeting", "needs"] },
      { count: 3, templateId: td.id, handoverReason: "Fehlendes Wissen", phases: ["greeting", "needs", "qualification"] },
      // Erstnachricht vor 8 Tagen — nur im 30-Tage-Zeitraum
      { count: 1, templateId: td.id, recentOutbound: true, phases: ["greeting"], firstSentAt: plus(now, -8 * DAY) },
      // Vorlage C: nur 9 Erstnachrichten, keine Antwort → kein Vorlagenvergleich
      { count: 8, templateId: tc.id, recentOutbound: true, phases: ["greeting"] },
      { count: 1, templateId: tc.id, handoverReason: "Wunsch nach Mensch", recentOutbound: true, phases: ["greeting"] },
    ]);

    const result = await setterWeaknesses(org, { days: 30, now });
    expect(result).toMatchObject({ enoughData: true, conversations: 20 });
    // Antwortquote genau 20 % ist nicht niedrig; Abmeldungen genau 10 % und Übergaben genau
    // 25 % sind auffällig; „Bedarf“ erreicht 10, 3 enden dort (30 %); „Qualifizierung“
    // endet zu 100 %, wird aber nur von 3 erreicht (mindestens 10 nötig).
    expect(result.findings.map((finding) => finding.id)).toEqual(["phase_dropoff:needs", "opt_out_high", "handover_high"]);
    const byId = Object.fromEntries(result.findings.map((finding) => [finding.id, finding]));
    expect(byId["phase_dropoff:needs"].evidence).toMatchObject({ numerator: 3, denominator: 10, rate: 0.3 });
    expect(byId.opt_out_high.evidence).toMatchObject({ numerator: 2, denominator: 20, rate: 0.1 });
    expect(byId.handover_high.evidence).toMatchObject({ numerator: 5, denominator: 20, rate: 0.25 });

    // 7 Tage: nur 19 Gespräche → zu wenig Daten, keine Befunde
    const short = await setterWeaknesses(org, { days: 7, now });
    expect(short).toMatchObject({ days: 7, enoughData: false, conversations: 19, minConversations: 20, findings: [] });
    // Zeitraum wird auf 7–180 Tage begrenzt
    expect((await setterWeaknesses(org, { days: 2, now })).days).toBe(7);
    expect((await setterWeaknesses(org, { days: 365, now })).days).toBe(180);
  });
});

/* ── Wochenbericht ───────────────────────────────────────────────────── */

describe("Setter-Wochenbericht (§9.3)", () => {
  it("meldet montags ab 7 Uhr die Vorwoche — einmal, nur an setter.manage", async () => {
    const { organization, ctx, user: owner } = await createTestOrganization();
    const org = organization.id;
    await prisma.setterConfig.create({ data: { organizationId: org, status: "ACTIVE", draft: {} } });
    const manager = await addMember(ctx, "MANAGER");
    const sales = await addMember(ctx, "SALES");
    const reader = await addMember(ctx, "USER");
    const suspended = await addMember(ctx, "MANAGER");
    await prisma.membership.update({
      where: { organizationId_userId: { organizationId: org, userId: suspended.user.id } },
      data: { status: "SUSPENDED" },
    });

    // Vorwoche Mo 19.10. 00:00 CEST (18.10. 22:00 UTC) bis Mo 26.10. 00:00 CET (25.10. 23:00 UTC)
    const firstMessages = [
      new Date("2026-10-18T21:30:00Z"), // So 18.10. 23:30 — davor
      new Date("2026-10-18T22:30:00Z"), // Mo 19.10. 00:30 — drin
      new Date("2026-10-25T22:30:00Z"), // So 25.10. 23:30 (nach der Zeitumstellung) — drin
      new Date("2026-10-25T23:30:00Z"), // Mo 26.10. 00:30 — danach
    ];
    for (const sentAt of firstMessages) {
      const leadRow = await lead(org, { createdAt: plus(sentAt, -2 * MIN), qualificationStatus: "qualified" });
      const row = await conversation(org, { leadId: leadRow.id, createdAt: plus(sentAt, -2 * MIN) });
      await messages(org, row.id, [
        { purpose: "first_message", sentAt, status: "DELIVERED" },
        { purpose: "inbound", sentAt: plus(sentAt, 5 * MIN) },
        { purpose: "reply", sentAt: plus(sentAt, 6 * MIN) },
      ]);
    }
    const reports = () => prisma.notification.findMany({ where: { organizationId: org, type: "SETTER_REPORT" } });

    // Montag 06:30 lokal und Dienstag: nicht fällig
    for (const notYet of [new Date("2026-10-26T05:30:00Z"), new Date("2026-10-27T08:00:00Z")]) {
      const run = await runWeeklySetterReports(notYet, { organizationIds: [org] });
      expect(run.skipped).toEqual([{ organizationId: org, reason: "not_due" }]);
    }
    expect(await reports()).toHaveLength(0);

    // Montag 07:00 lokal
    const run = await runWeeklySetterReports(new Date("2026-10-26T06:00:00Z"), { organizationIds: [org] });
    expect(run.reported).toEqual([{ organizationId: org, year: 2026, week: 43, recipients: 2 }]);
    const sentReports = await reports();
    expect(sentReports.map((row) => row.userId).sort()).toEqual([owner.id, manager.user.id].sort());
    for (const report of sentReports) {
      expect(report.title).toBe("KI-Setter Wochenbericht KW 43/2026");
      expect(report.link).toBe("/leads/setter");
      expect(report.dedupeKey).toBe("setter-report:2026-W43");
      const body = plain(report.body ?? "");
      expect(body).toContain("Zeitraum Mo 19.10.–So 25.10.2026 (Europe/Berlin)");
      // Sommerzeitsicher: beide Gespräche am Rand der Woche zählen, die außerhalb nicht.
      expect(body).toContain("Bearbeitete Leads: 2");
      expect(body).toContain("Touchpoints: 4");
      expect(body).toContain("Speed-to-Lead: 2 Min. (Median, n = 2)");
      expect(body).toContain("Antwortquote: 100 % (2/2)");
      expect(body).toContain("Qualifiziert: 2/2");
      expect(body).toContain("Hot Leads: 2/2");
      expect(body).toContain("Gebuchte Termine: 0/2");
      expect(body).toContain("Setting-Rate: 0 % (0/2)");
      expect(body).toContain("Show-Rate: keine Daten (0/0)");
      expect(body).toContain("No-Shows: 0");
      expect(body).toContain("Reaktionszeit: 1 Min. (Median, n = 2)");
    }
    for (const member of [sales, reader, suspended]) {
      expect(sentReports.some((row) => row.userId === member.user.id)).toBe(false);
    }

    // Zweiter Lauf eine Stunde später: Duplikatschutz, keine zweite Meldung
    const again = await runWeeklySetterReports(new Date("2026-10-26T07:00:00Z"), { organizationIds: [org] });
    expect(again.reported).toEqual([]);
    expect(again.skipped).toEqual([{ organizationId: org, reason: "already_sent" }]);
    expect(await reports()).toHaveLength(2);
  });

  it("schickt ohne Aktivität keinen Bericht und rechnet in der Zeitzone des Setters", async () => {
    const { organization } = await createTestOrganization();
    const org = organization.id;
    await prisma.setterConfig.create({
      data: { organizationId: org, status: "ACTIVE", draft: { timing: { timezone: "America/New_York" } } },
    });
    // Mo 02:00 in New York: noch nicht fällig
    expect((await runWeeklySetterReports(new Date("2026-10-26T06:00:00Z"), { organizationIds: [org] })).skipped).toEqual([
      { organizationId: org, reason: "not_due" },
    ]);
    // Mo 08:00 in New York: fällig, aber ohne Aktivität
    expect((await runWeeklySetterReports(new Date("2026-10-26T12:00:00Z"), { organizationIds: [org] })).skipped).toEqual([
      { organizationId: org, reason: "no_activity" },
    ]);
    expect(await prisma.notification.count({ where: { organizationId: org, type: "SETTER_REPORT" } })).toBe(0);

    // Ein pausierter Setter bekommt keinen Bericht.
    await prisma.setterConfig.update({ where: { organizationId: org }, data: { status: "PAUSED" } });
    const paused = await runWeeklySetterReports(new Date("2026-10-26T12:00:00Z"), { organizationIds: [org] });
    expect(paused).toEqual({ reported: [], skipped: [], failed: [] });
  });

  it("formuliert Titel und Text mit Zählern und Nennern", () => {
    const window = previousWeekWindow(new Date("2026-05-18T08:00:00Z"), TZ);
    const { title, body } = weeklyReportMessage(
      {
        period: { from: iso(window.from), to: iso(window.to) },
        conversations: 12,
        leadsProcessed: { value: 12 },
        touchpoints: { value: 34 },
        speedToLead: { value: 90 * 1000, n: 12 },
        contactAttempts: { value: 15 },
        deliveryRate: rate(14, 15),
        failed: { value: 1, numerator: 1, denominator: 15 },
        replyRate: rate(6, 12),
        qualified: { value: 4, numerator: 4, denominator: 12 },
        hotLeads: { value: 1, numerator: 1, denominator: 4 },
        bookedAppointments: { value: 3, numerator: 3, denominator: 12 },
        settingRate: rate(3, 12),
        appointmentRate: rate(3, 4),
        showRate: rate(2, 3),
        noShows: { value: 1, numerator: 1, denominator: 3 },
        responseTime: { value: null, n: 0 },
      },
      window,
      TZ,
    );
    expect(title).toBe("KI-Setter Wochenbericht KW 20/2026");
    expect(plain(body)).toBe(
      [
        "Zeitraum Mo 11.05.–So 17.05.2026 (Europe/Berlin)",
        "Bearbeitete Leads: 12",
        "Touchpoints: 34",
        "Speed-to-Lead: 2 Min. (Median, n = 12)",
        "Antwortquote: 50 % (6/12)",
        "Qualifiziert: 4/12",
        "Hot Leads: 1/4",
        "Gebuchte Termine: 3/12",
        "Setting-Rate: 25 % (3/12)",
        "Show-Rate: 66,7 % (2/3)",
        "No-Shows: 1",
        "Reaktionszeit: keine Daten",
      ].join(" · "),
    );
  });
});
