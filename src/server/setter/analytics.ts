import "server-only";
import { z } from "zod";
import type { Prisma } from "@/generated/prisma/client";
import type { MeetingStatus, WaMessageStatus } from "@/generated/prisma/enums";
import { ValidationError } from "@/lib/api/errors";
import { prisma } from "@/lib/db";
import { logError, logInfo } from "@/lib/logger";
import { roleHasPermission } from "@/lib/rbac";
import { parseDefinition, type SetterDefinition } from "@/lib/setter/definition";
import { isValidTimeZone } from "@/lib/setter/time";
import {
  WEAKNESS_DEFAULT_DAYS,
  WEAKNESS_MAX_DAYS,
  WEAKNESS_MIN_CONVERSATIONS,
  WEAKNESS_MIN_DAYS,
  computeFunnel,
  conversationOutcome,
  formatCount,
  formatPercent,
  handoverReasonGroup,
  isWeeklyReportDue,
  medianOf,
  normalizePhaseHistory,
  previousWeekWindow,
  rate,
  responseTimes,
  weeklyReportDedupeKey,
  weeklyReportMessage,
  type ConversationOutcome,
  type SetterFinding,
  type SetterFunnel,
  type SetterMetrics,
  type SetterRate,
  type SetterWeaknesses,
} from "@/lib/setter/analytics";
import { notify } from "@/server/services/notifications";
import { setterSystemContext } from "./context";

/**
 * Kennzahlen, Gesprächs-Funnel, Schwachstellen und Wochenbericht des
 * WhatsApp-Setters (Leitfaden §9).
 *
 * Grundsatz: nur echte Gespräche (`isSimulation = false`), jede Quote mit
 * Zähler und Nenner, kein Wert ohne Datengrundlage, Zeitraum immer dabei,
 * nichts geschätzt. Ergebnisse der Kohorte (Antworten, Termine,
 * Qualifizierung) werden bis heute beobachtet. Jede Abfrage ist auf den
 * Arbeitsbereich beschränkt; die Rechenregeln stehen in `@/lib/setter/analytics`.
 */

const DAY = 24 * 60 * 60 * 1000;
const DEFAULT_TIMEZONE = "Europe/Berlin";
const CHUNK = 1000;

/** Setter-Termine, die als gebucht zählen (Kennzahlen §9.1). */
const BOOKED_STATUSES: MeetingStatus[] = ["SCHEDULED", "COMPLETED", "NO_SHOW"];
/** Im Funnel zählt auch eine Umbuchung als gebucht (§9.2). */
const FUNNEL_BOOKED_STATUSES: MeetingStatus[] = ["SCHEDULED", "COMPLETED", "NO_SHOW", "RESCHEDULED"];
/** Kontaktversuche: gesendet, zugestellt, gelesen oder fehlgeschlagen. */
const ATTEMPT_STATUSES: WaMessageStatus[] = ["SENT", "DELIVERED", "READ", "FAILED"];

type Period = { from: Date; to: Date };

function periodOf({ from, to }: Period) {
  return { from: from.toISOString(), to: to.toISOString() };
}

/* ── Abfrageparameter der API ──────────────────────────────────────────── */

const DEFAULT_PERIOD_DAYS = 30;
const MAX_PERIOD_DAYS = 366;

const dateParam = z
  .string()
  .trim()
  .refine((value) => !Number.isNaN(Date.parse(value)), "Ungültiges Datum (ISO 8601 erwartet).")
  .transform((value) => new Date(value));

const periodQuerySchema = z.object({ from: dateParam.optional(), to: dateParam.optional() });

/** `?from=&to=` (ISO 8601); ohne Angabe die letzten 30 Tage bis jetzt. */
export function parsePeriodQuery(params: URLSearchParams, now: Date = new Date()): Period {
  const query = periodQuerySchema.parse({ from: params.get("from") || undefined, to: params.get("to") || undefined });
  const to = query.to ?? now;
  const from = query.from ?? new Date(to.getTime() - DEFAULT_PERIOD_DAYS * DAY);
  if (from >= to) {
    throw ValidationError("Der Zeitraum ist leer: „von“ muss vor „bis“ liegen.", { fields: { from: "Muss vor „bis“ liegen." } });
  }
  if (to.getTime() - from.getTime() > MAX_PERIOD_DAYS * DAY) {
    throw ValidationError(`Der Zeitraum darf höchstens ${MAX_PERIOD_DAYS} Tage umfassen.`, { fields: { from: "Zeitraum zu lang." } });
  }
  return { from, to };
}

const weaknessQuerySchema = z.object({
  days: z.coerce
    .number()
    .int("Ganze Zahl erwartet.")
    .min(WEAKNESS_MIN_DAYS, `Mindestens ${WEAKNESS_MIN_DAYS} Tage.`)
    .max(WEAKNESS_MAX_DAYS, `Höchstens ${WEAKNESS_MAX_DAYS} Tage.`)
    .default(WEAKNESS_DEFAULT_DAYS),
});

/** `?days=` (7–180, Standard 30). */
export function parseWeaknessQuery(params: URLSearchParams): { days: number } {
  return weaknessQuerySchema.parse({ days: params.get("days") || undefined });
}

function chunks<T>(items: readonly T[], size = CHUNK): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) result.push(items.slice(index, index + size));
  return result;
}

/* ── Daten laden ──────────────────────────────────────────────────────── */

/** Freigegebene Definition (sonst der Entwurf, sonst Standardwerte). */
export async function loadSetterDefinition(organizationId: string): Promise<SetterDefinition> {
  const config = await prisma.setterConfig.findUnique({
    where: { organizationId },
    select: { id: true, draft: true, publishedVersionNo: true },
  });
  if (!config) return parseDefinition(undefined);
  const version =
    (config.publishedVersionNo !== null
      ? await prisma.setterConfigVersion.findUnique({
          where: { setterConfigId_versionNo: { setterConfigId: config.id, versionNo: config.publishedVersionNo } },
          select: { definition: true },
        })
      : null) ??
    (await prisma.setterConfigVersion.findFirst({
      where: { setterConfigId: config.id },
      orderBy: { versionNo: "desc" },
      select: { definition: true },
    }));
  return parseDefinition(version?.definition ?? config.draft);
}

export function setterTimeZone(definition: SetterDefinition): string {
  return isValidTimeZone(definition.timing.timezone) ? definition.timing.timezone : DEFAULT_TIMEZONE;
}

const realMessage = (organizationId: string) =>
  ({ organizationId, isSimulation: false, conversation: { isSimulation: false } }) satisfies Prisma.WaMessageWhereInput;

/** Kohorte §9.1: echte Gespräche, deren (erste) Erstnachricht im Zeitraum gesendet wurde. */
async function cohortByFirstMessage(organizationId: string, { from, to }: Period): Promise<{ id: string; firstSentAt: Date }[]> {
  const groups = await prisma.waMessage.groupBy({
    by: ["conversationId"],
    where: { ...realMessage(organizationId), direction: "OUT", purpose: "first_message", sentAt: { not: null, lt: to } },
    _min: { sentAt: true },
    having: { sentAt: { _min: { gte: from } } },
  });
  return groups.flatMap((group) => (group._min.sentAt ? [{ id: group.conversationId, firstSentAt: group._min.sentAt }] : []));
}

const conversationSelect = {
  id: true,
  leadId: true,
  createdAt: true,
  phase: true,
  phaseHistory: true,
  aiState: true,
  handoverReason: true,
  status: true,
  optOutAt: true,
  lead: { select: { createdAt: true, qualificationStatus: true } },
  messages: {
    where: { isSimulation: false },
    select: { direction: true, purpose: true, status: true, sentAt: true, createdAt: true, templateId: true },
    orderBy: { createdAt: "asc" },
  },
} satisfies Prisma.WaConversationSelect;

type LoadedConversation = Prisma.WaConversationGetPayload<{ select: typeof conversationSelect }>;

async function loadConversationsByIds(organizationId: string, ids: readonly string[]): Promise<LoadedConversation[]> {
  const result: LoadedConversation[] = [];
  for (const part of chunks(ids)) {
    result.push(
      ...(await prisma.waConversation.findMany({
        where: { organizationId, isSimulation: false, id: { in: part } },
        select: conversationSelect,
      })),
    );
  }
  return result;
}

type LeadMeeting = { leadId: string; status: MeetingStatus; bookedBy: string | null };

/** Termine der Leads (nicht gelöscht) — Setter-Termine und vom Team gebuchte. */
async function loadMeetings(organizationId: string, leadIds: readonly string[]): Promise<Map<string, LeadMeeting[]>> {
  const byLead = new Map<string, LeadMeeting[]>();
  for (const part of chunks(leadIds)) {
    const rows = await prisma.meeting.findMany({
      where: { organizationId, leadId: { in: part }, deletedAt: null },
      select: { leadId: true, status: true, bookedBy: true },
    });
    for (const row of rows) {
      if (!row.leadId) continue;
      const list = byLead.get(row.leadId) ?? [];
      list.push({ leadId: row.leadId, status: row.status, bookedBy: row.bookedBy });
      byLead.set(row.leadId, list);
    }
  }
  return byLead;
}

function leadIdsOf(conversations: readonly LoadedConversation[]): string[] {
  return [...new Set(conversations.flatMap((conversation) => (conversation.leadId ? [conversation.leadId] : [])))];
}

function setterMeetings(meetings: Map<string, LeadMeeting[]>, leadId: string | null, statuses: readonly MeetingStatus[]): LeadMeeting[] {
  if (!leadId) return [];
  return (meetings.get(leadId) ?? []).filter((meeting) => meeting.bookedBy === "setter" && statuses.includes(meeting.status));
}

function lastTimes(conversation: LoadedConversation): { lastOutboundAt: Date | null; lastInboundAt: Date | null } {
  let lastOutboundAt: Date | null = null;
  let lastInboundAt: Date | null = null;
  for (const message of conversation.messages) {
    if (message.direction === "OUT") {
      if (message.sentAt && (!lastOutboundAt || message.sentAt > lastOutboundAt)) lastOutboundAt = message.sentAt;
    } else {
      const at = message.sentAt ?? message.createdAt;
      if (!lastInboundAt || at > lastInboundAt) lastInboundAt = at;
    }
  }
  return { lastOutboundAt, lastInboundAt };
}

function outcomeOf(conversation: LoadedConversation, meetings: Map<string, LeadMeeting[]>, now: Date): ConversationOutcome {
  return conversationOutcome(
    {
      optOutAt: conversation.optOutAt,
      booked: setterMeetings(meetings, conversation.leadId, FUNNEL_BOOKED_STATUSES).length > 0,
      aiState: conversation.aiState,
      handoverReason: conversation.handoverReason,
      status: conversation.status,
      ...lastTimes(conversation),
    },
    now,
  );
}

/** Hat der Lead nach der Erstnachricht geantwortet? */
function hasReply(conversation: LoadedConversation, firstSentAt: Date): boolean {
  return conversation.messages.some((message) => message.direction === "IN" && (message.sentAt ?? message.createdAt) >= firstSentAt);
}

/* ── Kennzahlen (§9.1) ────────────────────────────────────────────────── */

/**
 * Alle Kennzahlen aus §9.1 für [from, to). Kohorte = echte Gespräche, deren
 * Erstnachricht im Zeitraum gesendet wurde; Touchpoints und Kontaktversuche
 * zählen Nachrichten, die im Zeitraum gesendet (bzw. versucht) wurden.
 */
export async function setterMetrics(organizationId: string, period: Period): Promise<SetterMetrics> {
  const { from, to } = period;
  const cohort = await cohortByFirstMessage(organizationId, period);
  const firstSent = new Map(cohort.map((entry) => [entry.id, entry.firstSentAt]));
  const conversations = await loadConversationsByIds(organizationId, [...firstSent.keys()]);
  const meetings = await loadMeetings(organizationId, leadIdsOf(conversations));

  const [touchpoints, attemptGroups] = await Promise.all([
    // Touchpoints: alle im Zeitraum gesendeten Nachrichten an Leads.
    prisma.waMessage.count({ where: { ...realMessage(organizationId), direction: "OUT", sentAt: { gte: from, lt: to } } }),
    // Kontaktversuche: Erstnachrichten und Follow-ups im Zeitraum. Ohne Versandzeit
    // (vor der Übertragung fehlgeschlagen) zählt der geplante bzw. angelegte Zeitpunkt.
    prisma.waMessage.groupBy({
      by: ["status"],
      where: {
        ...realMessage(organizationId),
        direction: "OUT",
        purpose: { in: ["first_message", "followup"] },
        status: { in: ATTEMPT_STATUSES },
        OR: [
          { sentAt: { gte: from, lt: to } },
          { sentAt: null, scheduledFor: { gte: from, lt: to } },
          { sentAt: null, scheduledFor: null, createdAt: { gte: from, lt: to } },
        ],
      },
      _count: { _all: true },
    }),
  ]);
  const attemptsBy = (statuses: WaMessageStatus[]) =>
    attemptGroups.filter((group) => statuses.includes(group.status)).reduce((sum, group) => sum + group._count._all, 0);
  const attempts = attemptsBy(ATTEMPT_STATUSES);
  const delivered = attemptsBy(["DELIVERED", "READ"]);
  const failed = attemptsBy(["FAILED"]);

  const processed = conversations.length;
  let replied = 0;
  const speed: number[] = [];
  const responses: number[] = [];
  const qualifiedLeads = new Set<string>();
  const optedOutLeads = new Set<string>();
  const leadIds = new Set<string>();

  for (const conversation of conversations) {
    const firstSentAt = firstSent.get(conversation.id);
    if (!firstSentAt) continue;
    if (hasReply(conversation, firstSentAt)) replied += 1;
    if (conversation.lead && firstSentAt >= conversation.lead.createdAt) speed.push(firstSentAt.getTime() - conversation.lead.createdAt.getTime());
    responses.push(...responseTimes(conversation.messages));
    if (conversation.leadId) {
      leadIds.add(conversation.leadId);
      if (conversation.lead?.qualificationStatus === "qualified") qualifiedLeads.add(conversation.leadId);
      if (conversation.optOutAt) optedOutLeads.add(conversation.leadId);
    }
  }

  const bookedLeads = new Set([...leadIds].filter((leadId) => setterMeetings(meetings, leadId, BOOKED_STATUSES).length > 0));
  // Hot Lead: qualifiziert, (noch) kein Termin — auch keiner vom Team —, kein Opt-out (§7.9).
  const hotLeads = [...qualifiedLeads].filter(
    (leadId) =>
      !optedOutLeads.has(leadId) && !(meetings.get(leadId) ?? []).some((meeting) => BOOKED_STATUSES.includes(meeting.status)),
  );
  const bookedQualified = [...bookedLeads].filter((leadId) => qualifiedLeads.has(leadId)).length;

  let completed = 0;
  let noShows = 0;
  for (const leadId of leadIds) {
    for (const meeting of setterMeetings(meetings, leadId, ["COMPLETED", "NO_SHOW"])) {
      if (meeting.status === "COMPLETED") completed += 1;
      else noShows += 1;
    }
  }

  return {
    period: periodOf(period),
    conversations: processed,
    leadsProcessed: { value: processed },
    touchpoints: { value: touchpoints },
    speedToLead: medianOf(speed),
    contactAttempts: { value: attempts },
    deliveryRate: rate(delivered, attempts),
    failed: { value: failed, numerator: failed, denominator: attempts },
    replyRate: rate(replied, processed),
    qualified: { value: qualifiedLeads.size, numerator: qualifiedLeads.size, denominator: processed },
    hotLeads: { value: hotLeads.length, numerator: hotLeads.length, denominator: qualifiedLeads.size },
    bookedAppointments: { value: bookedLeads.size, numerator: bookedLeads.size, denominator: processed },
    settingRate: rate(bookedLeads.size, processed),
    // Zähler: Termine qualifizierter Leads — so bleibt die Quote ≤ 100 %, auch wenn
    // ohne Qualifizierung gebucht werden darf.
    appointmentRate: rate(bookedQualified, qualifiedLeads.size),
    showRate: rate(completed, completed + noShows),
    noShows: { value: noShows, numerator: noShows, denominator: completed + noShows },
    responseTime: medianOf(responses),
  };
}

/* ── Funnel (§9.2) ────────────────────────────────────────────────────── */

/** Gesprächs-Funnel: Kohorte = echte Gespräche, die im Zeitraum begonnen haben. */
export async function setterFunnel(organizationId: string, options: Period & { now?: Date }): Promise<SetterFunnel> {
  const { from, to, now = new Date() } = options;
  const conversations: LoadedConversation[] = [];
  let cursor: string | undefined;
  // Seitenweise, damit auch große Zeiträume nicht in einer Abfrage landen.
  for (;;) {
    const page = await prisma.waConversation.findMany({
      where: { organizationId, isSimulation: false, createdAt: { gte: from, lt: to } },
      select: conversationSelect,
      orderBy: { id: "asc" },
      take: CHUNK,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    conversations.push(...page);
    if (page.length < CHUNK) break;
    cursor = page[page.length - 1].id;
  }
  const [definition, meetings] = await Promise.all([
    loadSetterDefinition(organizationId),
    loadMeetings(organizationId, leadIdsOf(conversations)),
  ]);
  const funnel = computeFunnel(
    conversations.map((conversation) => ({
      history: normalizePhaseHistory(conversation.phaseHistory, conversation.phase),
      outcome: outcomeOf(conversation, meetings, now),
    })),
    definition.phases,
  );
  return { period: periodOf({ from, to }), ...funnel };
}

/* ── Schwachstellen (§9.4) ────────────────────────────────────────────── */

export function clampWeaknessDays(days: number | undefined): number {
  if (days === undefined || !Number.isFinite(days)) return WEAKNESS_DEFAULT_DAYS;
  return Math.min(WEAKNESS_MAX_DAYS, Math.max(WEAKNESS_MIN_DAYS, Math.round(days)));
}

const share = (value: SetterRate) => formatPercent(value.rate);
const ofCount = (value: SetterRate, unit: string) => `${formatCount(value.numerator)} von ${formatCount(value.denominator)} ${unit}`;

/**
 * Deterministische Schwachstellen aus den eigenen Daten (keine Branchenwerte,
 * keine Prognosen, keine KI). Kohorte wie bei den Kennzahlen: echte Gespräche,
 * deren Erstnachricht in den letzten `days` Tagen (7–180) gesendet wurde.
 */
export async function setterWeaknesses(organizationId: string, options: { days?: number; now?: Date } = {}): Promise<SetterWeaknesses> {
  const days = clampWeaknessDays(options.days);
  const now = options.now ?? new Date();
  const period = { from: new Date(now.getTime() - days * DAY), to: now };
  const cohort = await cohortByFirstMessage(organizationId, period);
  const base = { period: periodOf(period), days, minConversations: WEAKNESS_MIN_CONVERSATIONS, conversations: cohort.length };
  if (cohort.length < WEAKNESS_MIN_CONVERSATIONS) return { ...base, enoughData: false, findings: [] };

  const firstSent = new Map(cohort.map((entry) => [entry.id, entry.firstSentAt]));
  const conversations = await loadConversationsByIds(organizationId, [...firstSent.keys()]);
  const [definition, meetings] = await Promise.all([
    loadSetterDefinition(organizationId),
    loadMeetings(organizationId, leadIdsOf(conversations)),
  ]);
  const total = conversations.length;
  const findings: SetterFinding[] = [];

  // Antworten insgesamt und je Vorlage der Erstnachricht.
  const byTemplate = new Map<string, { sent: number; replied: number }>();
  let replied = 0;
  for (const conversation of conversations) {
    const firstSentAt = firstSent.get(conversation.id) as Date;
    const answered = hasReply(conversation, firstSentAt);
    if (answered) replied += 1;
    const first = conversation.messages.find(
      (message) => message.direction === "OUT" && message.purpose === "first_message" && message.sentAt?.getTime() === firstSentAt.getTime(),
    );
    if (first?.templateId) {
      const entry = byTemplate.get(first.templateId) ?? { sent: 0, replied: 0 };
      entry.sent += 1;
      if (answered) entry.replied += 1;
      byTemplate.set(first.templateId, entry);
    }
  }
  const replyRate = rate(replied, total);

  // Antwortquote insgesamt < 20 % = niedrig.
  if (replyRate.rate !== null && replyRate.rate < 0.2) {
    const templateId = definition.firstMessage.templateId;
    findings.push({
      id: "reply_rate_low",
      kind: "reply_rate_low",
      title: "Niedrige Antwortquote",
      basis: `${ofCount(replyRate, "Gesprächen")} (${share(replyRate)}) haben auf die Erstnachricht geantwortet – auffällig unter 20 %.`,
      evidence: { numerator: replyRate.numerator, denominator: replyRate.denominator, rate: replyRate.rate, threshold: 0.2 },
      benefit: "Jede zusätzliche Antwort ist ein Gespräch, in dem der Setter qualifizieren und einen Termin anbieten kann.",
      suggestions: [
        "Erstnachricht prüfen: Anlass der Anfrage klar nennen und mit einer einfach zu beantwortenden Frage enden.",
        "Speed-to-Lead und Versandzeiten prüfen – kommt die Erstnachricht zeitnah zum Lead-Eingang?",
        "Follow-ups prüfen: Anzahl, Abstände und Text.",
      ],
      risks: [
        "Werblichere Texte können mehr Abmeldungen auslösen und die Qualitätsbewertung der Nummer senken.",
        "Eine geänderte Vorlage muss neu bei Meta eingereicht und genehmigt werden.",
      ],
      ...(templateId ? { action: { type: "revise_template" as const, templateId } } : {}),
    });
  }

  // Vorlagenvergleich ab 10 Erstnachrichten je Vorlage: auffällig bei ≤ 60 % des Durchschnitts.
  if (replyRate.rate !== null && replyRate.rate > 0) {
    const candidates = [...byTemplate.entries()].filter(([, entry]) => entry.sent >= 10);
    const templates = candidates.length
      ? await prisma.waTemplate.findMany({
          where: { organizationId, id: { in: candidates.map(([id]) => id) } },
          select: { id: true, name: true },
        })
      : [];
    const names = new Map(templates.map((template) => [template.id, template.name]));
    const threshold = replyRate.rate * 0.6;
    for (const [templateId, entry] of candidates) {
      const templateRate = rate(entry.replied, entry.sent);
      if (templateRate.rate === null || templateRate.rate > threshold) continue;
      const name = names.get(templateId) ?? "Unbekannte Vorlage";
      findings.push({
        id: `template_reply_rate:${templateId}`,
        kind: "template_reply_rate",
        title: `Vorlage „${name}“ wird seltener beantwortet`,
        basis:
          `Antwortquote ${share(templateRate)} (${ofCount(templateRate, "Erstnachrichten")}) gegenüber ` +
          `${share(replyRate)} (${ofCount(replyRate, "Gesprächen")}) im eigenen Durchschnitt – auffällig ab höchstens 60 % des Durchschnitts (${formatPercent(threshold)}).`,
        evidence: {
          numerator: templateRate.numerator,
          denominator: templateRate.denominator,
          rate: templateRate.rate,
          threshold,
          reference: replyRate,
        },
        benefit: "Die Erstnachricht entscheidet, ob ein Gespräch zustande kommt – eine bessere Vorlage wirkt auf jeden Lead, der sie erhält.",
        suggestions: [
          "Text mit besser beantworteten Vorlagen vergleichen (Länge, Anrede, Frage am Ende).",
          "Eine überarbeitete Fassung als neue Vorlagenversion im Entwurf anlegen und erst nach der Genehmigung umstellen.",
          "Unterschiede bei Quelle und Zeitpunkt der Leads mitbedenken – der Vergleich zeigt einen Zusammenhang, keine Ursache.",
        ],
        risks: [
          "Bei wenigen Erstnachrichten schwanken Quoten stark; ab 10 ist der Vergleich ein Hinweis, kein Beweis.",
          "Die neue Version muss von Meta genehmigt werden; bis dahin bleibt die bisherige aktiv.",
        ],
        action: { type: "revise_template", templateId },
      });
    }
  }

  // Phase auffällig: ≥ 30 % der Gespräche, die sie erreichen (mind. 10), enden dort (ohne Termin).
  const funnel = computeFunnel(
    conversations.map((conversation) => ({
      history: normalizePhaseHistory(conversation.phaseHistory, conversation.phase),
      outcome: outcomeOf(conversation, meetings, now),
    })),
    definition.phases,
  );
  for (const phase of funnel.phases) {
    if (phase.reached < 10 || phase.dropOff.rate === null || phase.dropOff.rate < 0.3) continue;
    const reasons = (
      [
        ["no_answer", "keine Antwort"],
        ["handover", "Übergabe"],
        ["opt_out", "Opt-out"],
        ["closed", "geschlossen"],
      ] as const
    )
      .filter(([key]) => phase.ended[key] > 0)
      .map(([key, label]) => `${label} ${formatCount(phase.ended[key])}`)
      .join(", ");
    findings.push({
      id: `phase_dropoff:${phase.key}`,
      kind: "phase_dropoff",
      title: `Viele Gespräche enden in der Phase „${phase.label}“`,
      basis:
        `${ofCount(phase.dropOff, "Gesprächen")}, die diese Phase erreicht haben (${share(phase.dropOff)}), endeten hier ohne Termin` +
        `${reasons ? ` (${reasons})` : ""} – auffällig ab 30 % bei mindestens 10 Gesprächen.`,
      evidence: { numerator: phase.dropOff.numerator, denominator: phase.dropOff.denominator, rate: phase.dropOff.rate, threshold: 0.3 },
      benefit: "Hier verliert der Setter beobachtbar die meisten Gespräche – jede Verbesserung bringt mehr Leads in Richtung Termin.",
      suggestions: [
        "Ziel und Fragen dieser Phase prüfen: höchstens eine Frage pro Nachricht, nichts erneut fragen, was schon bekannt ist.",
        "Gespräche, die hier geendet haben, stichprobenartig lesen und in der Simulation nachstellen.",
        "Wiederkehrende Einwände mit freigegebenen Antworten hinterlegen.",
      ],
      risks: [
        "Die Daten zeigen, wo Gespräche enden, nicht warum.",
        "Änderungen wirken erst nach erneuter Freigabe und sollten vorher in der Simulation getestet werden.",
      ],
      action: { type: "edit_phases" },
    });
  }

  // Abmeldungen ab 10 %.
  const optOuts = rate(conversations.filter((conversation) => conversation.optOutAt).length, total);
  if (optOuts.rate !== null && optOuts.rate >= 0.1) {
    findings.push({
      id: "opt_out_high",
      kind: "opt_out_high",
      title: "Viele Abmeldungen",
      basis: `${ofCount(optOuts, "Gesprächen")} (${share(optOuts)}) endeten mit einer Abmeldung (Opt-out) – auffällig ab 10 %.`,
      evidence: { numerator: optOuts.numerator, denominator: optOuts.denominator, rate: optOuts.rate, threshold: 0.1 },
      benefit: "Weniger Abmeldungen schützen die Qualitätsbewertung der WhatsApp-Nummer und erhalten Leads für spätere Kontakte.",
      suggestions: [
        "Erstnachricht und Follow-ups weniger werblich und klar auf die Anfrage des Leads bezogen formulieren.",
        "Anzahl und Abstände der Follow-ups prüfen.",
        "Prüfen, ob die Einwilligung beim Lead-Eingang klar auf den Kontakt per WhatsApp hinweist.",
      ],
      risks: [
        "Weniger Follow-ups können auch weniger Antworten bedeuten.",
        "Abmeldungen sind verbindlich – betroffene Leads dürfen nicht erneut angeschrieben werden.",
      ],
      action: { type: "edit_followups" },
    });
  }

  // Übergaben ab 25 %.
  const handedOver = conversations.filter((conversation) => conversation.aiState === "PAUSED" && conversation.handoverReason);
  const handovers = rate(handedOver.length, total);
  if (handovers.rate !== null && handovers.rate >= 0.25) {
    const groups = new Map<string, number>();
    for (const conversation of handedOver) {
      const group = handoverReasonGroup(conversation.handoverReason ?? "");
      groups.set(group, (groups.get(group) ?? 0) + 1);
    }
    const top = [...groups.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "de"))
      .slice(0, 3)
      .map(([group, count]) => `${group} (${formatCount(count)})`)
      .join(", ");
    findings.push({
      id: "handover_high",
      kind: "handover_high",
      title: "Viele Übergaben an Menschen",
      basis: `${ofCount(handovers, "Gesprächen")} (${share(handovers)}) wurden an einen Menschen übergeben – auffällig ab 25 %. Häufigste Gründe: ${top}.`,
      evidence: { numerator: handovers.numerator, denominator: handovers.denominator, rate: handovers.rate, threshold: 0.25 },
      benefit: "Weniger unnötige Übergaben entlasten das Team; der Setter führt mehr Gespräche selbst bis zum Termin.",
      suggestions: [
        "Die häufigsten Übergabegründe ansehen und fehlendes Wissen, Einwände oder Preisangaben freigeben.",
        "Übergabepunkt (Score) prüfen, falls Übergaben dort gewollt ausgelöst werden.",
        "Kalender und Buchungszeiten prüfen, wenn Übergaben wegen fehlender Termine entstehen.",
      ],
      risks: [
        "Manche Übergaben sind gewollt (Beschwerde, Wunsch nach einem Menschen) und dürfen nicht unterbunden werden.",
        "Jede zusätzlich freigegebene Aussage muss stimmen – sie wird Leads gegenüber verbindlich.",
      ],
      action: { type: "edit_knowledge" },
    });
  }

  return { ...base, enoughData: true, findings };
}

/* ── Wochenbericht (§9.3) ─────────────────────────────────────────────── */

export type WeeklyReportSkipReason = "not_due" | "no_recipients" | "already_sent" | "no_activity";

export type WeeklyReportRun = {
  reported: { organizationId: string; year: number; week: number; recipients: number }[];
  skipped: { organizationId: string; reason: WeeklyReportSkipReason }[];
  failed: { organizationId: string }[];
};

/**
 * Wochenbericht für alle Arbeitsbereiche mit aktivem Setter: montags ab 7 Uhr
 * (Zeitzone des Setters) die Kennzahlen der Vorwoche an alle aktiven Mitglieder
 * mit `setter.manage`. Ohne Aktivität kein Bericht; der Duplikatschutz
 * `setter-report:<Jahr>-W<KW>` macht mehrfache (stündliche) Läufe unschädlich.
 */
export async function runWeeklySetterReports(
  now: Date = new Date(),
  options: { organizationIds?: string[] } = {},
): Promise<WeeklyReportRun> {
  const run: WeeklyReportRun = { reported: [], skipped: [], failed: [] };
  const configs = await prisma.setterConfig.findMany({
    where: {
      status: "ACTIVE",
      organization: { suspendedAt: null, deletedAt: null },
      // Optional eingeschränkt (z. B. ein Job je Arbeitsbereich oder Tests).
      ...(options.organizationIds ? { organizationId: { in: options.organizationIds } } : {}),
    },
    select: { organizationId: true },
    orderBy: { organizationId: "asc" },
  });

  for (const { organizationId } of configs) {
    try {
      const definition = await loadSetterDefinition(organizationId);
      const timeZone = setterTimeZone(definition);
      if (!isWeeklyReportDue(now, timeZone)) {
        run.skipped.push({ organizationId, reason: "not_due" });
        continue;
      }
      const window = previousWeekWindow(now, timeZone);
      const dedupeKey = weeklyReportDedupeKey(window);

      const members = await prisma.membership.findMany({
        where: { organizationId, status: "ACTIVE" },
        select: { userId: true, role: true },
      });
      const recipients = members.filter((member) => roleHasPermission(member.role, "setter.manage")).map((member) => member.userId);
      if (recipients.length === 0) {
        run.skipped.push({ organizationId, reason: "no_recipients" });
        continue;
      }
      const alreadySent = await prisma.notification.count({ where: { organizationId, dedupeKey, userId: { in: recipients } } });
      if (alreadySent >= recipients.length) {
        run.skipped.push({ organizationId, reason: "already_sent" });
        continue;
      }

      const metrics = await setterMetrics(organizationId, { from: window.from, to: window.to });
      if (metrics.leadsProcessed.value === 0 && metrics.touchpoints.value === 0) {
        run.skipped.push({ organizationId, reason: "no_activity" });
        continue;
      }

      const { title, body } = weeklyReportMessage(metrics, window, timeZone);
      const ctx = await setterSystemContext(organizationId);
      for (const userId of recipients) {
        await notify(ctx, { userId, type: "SETTER_REPORT", title, body, link: "/leads/setter", dedupeKey });
      }
      run.reported.push({ organizationId, year: window.year, week: window.week, recipients: recipients.length });
      logInfo("setter.weekly_report", { organizationId, year: window.year, week: window.week, recipients: recipients.length });
    } catch (error) {
      run.failed.push({ organizationId });
      logError("setter.weekly_report_failed", error, { organizationId });
    }
  }
  return run;
}
