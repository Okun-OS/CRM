import { z } from "zod";
import { isValidTimeZone, parseClock } from "./time";
import { TEMPLATE_VARIABLES, type QualificationQuestion } from "./rules";

/**
 * Setter-Definition (Leitfaden §4.1) mit Standardwerten und Prüfung vor der
 * Freigabe (§4.2). Ergänzt um Angebot und Wissen, weil das CRM dafür (noch)
 * keine eigenen Bereiche hat — die Inhalte stehen direkt im Setter.
 */

export const SETTER_SOURCES = ["meta", "google", "okun", "crm", "inbound_whatsapp"] as const;
export type SetterSource = (typeof SETTER_SOURCES)[number];

export const SOURCE_LABELS: Record<SetterSource, string> = {
  meta: "Meta-Lead-Formulare (Facebook/Instagram)",
  google: "Google-Lead-Formulare",
  okun: "Eigene Formulare und Landingpages (Eingangs-API)",
  crm: "Im CRM angelegt oder importiert",
  inbound_whatsapp: "Eingehende WhatsApp-Nachrichten",
};

const clock = z.string().regex(/^\d{1,2}:\d{2}$/, "Uhrzeit im Format HH:MM");
const hoursSchema = z.object({
  days: z.array(z.number().int().min(1).max(7)).max(7),
  from: clock,
  to: clock,
});

const questionSchema = z.object({
  key: z.string().regex(/^[a-z0-9_]{1,40}$/, "Schlüssel: Kleinbuchstaben, Ziffern, _"),
  label: z.string().trim().min(1).max(200),
  required: z.boolean().default(false),
  weight: z.number().int().min(0).max(100).default(10),
  answerType: z.enum(["text", "number", "choice", "yes_no"]).default("text"),
  options: z.array(z.string().max(100)).max(20).default([]),
  disqualifying: z.array(z.string().max(100)).max(20).default([]),
});

const phaseSchema = z.object({
  key: z.string().regex(/^[a-z0-9_]{1,40}$/),
  label: z.string().trim().min(1).max(60),
  goal: z.string().trim().max(300).default(""),
  condition: z.string().trim().max(300).optional(),
  enabled: z.boolean().default(true),
});

export const definitionSchema = z.object({
  identity: z.object({
    name: z.string().trim().max(80),
    role: z.string().trim().max(200),
    address: z.enum(["du", "sie"]),
    language: z.string().max(10),
    emoji: z.enum(["none", "sparse", "normal"]),
    maxLength: z.number().int(),
    style: z.string().trim().max(200),
    discloseAi: z.literal(true),
  }),
  firstMessage: z.object({
    mode: z.enum(["fixed", "personalized", "ai"]),
    templateId: z.string().nullable(),
    text: z.string().max(1024),
    fallbacks: z.record(z.string(), z.string().max(100)),
  }),
  timing: z.object({
    mode: z.enum(["immediate", "delay"]),
    delayMinutes: z.number().int().min(0).max(24 * 60),
    businessHours: hoursSchema,
    timezone: z.string().max(60),
    dailyLimit: z.number().int().min(1).max(10_000),
    firstMessageAnyTime: z.boolean(),
  }),
  triggers: z.object({ sources: z.array(z.enum(SETTER_SOURCES)) }),
  phases: z.array(phaseSchema).max(12),
  rules: z.object({
    mustAsk: z.array(z.string().max(200)).max(20),
    allowed: z.array(z.string().max(500)).max(50),
    forbidden: z.array(z.string().max(500)).max(50),
    priceLimits: z.string().max(1000),
    abortConditions: z.array(z.string().max(200)).max(20),
    escalation: z.array(z.string().max(200)).max(20),
  }),
  qualification: z.object({
    qualifiedThreshold: z.number().int(),
    questions: z.array(questionSchema).max(20),
  }),
  objections: z.array(z.object({ objection: z.string().trim().max(300), response: z.string().trim().max(1000) })).max(50),
  followups: z
    .array(z.object({ afterHours: z.number().int().min(1).max(24 * 60), templateId: z.string().nullable(), text: z.string().max(1024) }))
    .max(5),
  booking: z.object({
    enabled: z.boolean(),
    connectionId: z.string().nullable(),
    durationMinutes: z.number().int().min(10).max(480),
    bufferMinutes: z.number().int().min(0).max(240),
    leadTimeHours: z.number().int().min(0).max(24 * 14),
    businessHours: hoursSchema,
    requireQualified: z.boolean(),
    staffUserId: z.string().nullable(),
    slotsToOffer: z.number().int().min(1).max(5),
    horizonDays: z.number().int().min(1).max(60),
    reminderHoursBefore: z.number().int().min(1).max(24 * 7).nullable(),
    reminderTemplateId: z.string().nullable(),
    confirmationTemplateId: z.string().nullable(),
    inviteLead: z.boolean(),
  }),
  handoff: z.object({ atScore: z.number().int().nullable(), notifyHotLeads: z.boolean() }),
  noShow: z.object({ enabled: z.boolean(), delayHours: z.number().int().min(0).max(24 * 7), templateId: z.string().nullable(), text: z.string().max(1024) }),
  offer: z.object({
    name: z.string().max(200),
    description: z.string().max(4000),
    priceText: z.string().max(1000),
    benefits: z.array(z.string().max(300)).max(20),
    sellingPoints: z.array(z.string().max(300)).max(20),
    conditions: z.string().max(2000),
  }),
  knowledge: z.array(z.object({ title: z.string().trim().max(200), content: z.string().trim().max(4000) })).max(100),
});

export type SetterDefinition = z.infer<typeof definitionSchema>;
export type SetterPhase = z.infer<typeof phaseSchema>;

export function defaultDefinition(company = "unserem Unternehmen"): SetterDefinition {
  return {
    identity: {
      name: "OKUN Setter",
      role: "Digitaler Assistent für Lead-Qualifizierung und Terminvereinbarung",
      address: "du",
      language: "de",
      emoji: "sparse",
      maxLength: 400,
      style: "professionell, lösungsorientiert, freundlich",
      discloseAi: true,
    },
    firstMessage: {
      mode: "fixed",
      templateId: null,
      text: `Hallo {{vorname}}, danke für dein Interesse an {{angebot}}! Ich bin der digitale Assistent von ${company}. Darf ich dir kurz ein paar Fragen stellen, damit wir das Gespräch optimal vorbereiten können?`,
      fallbacks: { vorname: "", angebot: "unserem Angebot" },
    },
    timing: {
      mode: "immediate",
      delayMinutes: 0,
      businessHours: { days: [1, 2, 3, 4, 5], from: "08:00", to: "19:00" },
      timezone: "Europe/Berlin",
      dailyLimit: 200,
      firstMessageAnyTime: true,
    },
    triggers: { sources: ["meta", "google", "okun"] },
    phases: [
      { key: "greeting", label: "Begrüßung", goal: "Kontakt herstellen und Erlaubnis für Fragen einholen", enabled: true },
      { key: "needs", label: "Bedarf", goal: "Konkreten Bedarf verstehen", enabled: true },
      { key: "qualification", label: "Qualifizierung", goal: "Pflichtkriterien klären, ohne bekannte Antworten erneut zu erfragen", enabled: true },
      { key: "objections", label: "Einwände", goal: "Einwände mit freigegebenen Antworten behandeln", enabled: true },
      { key: "appointment", label: "Termin", goal: "Freien Termin anbieten und nach Bestätigung buchen", enabled: true },
      { key: "closing", label: "Abschluss", goal: "Zusammenfassung und Übergabe", enabled: true },
    ],
    rules: {
      mustAsk: [],
      allowed: ["Informationen aus der bestätigten Wissensbasis"],
      forbidden: ["Preise, Rabatte oder Garantien, die nicht freigegeben sind", "Erfundene Referenzen oder Kundenzahlen"],
      priceLimits: "Keine Preiszusagen ohne Freigabe.",
      abortConditions: ["Opt-out", "Beschwerde", "Wunsch nach einem Menschen"],
      escalation: ["Fehlendes Wissen", "Ausdrücklicher Wunsch nach Mensch", "Beschwerde", "Sonderfall"],
    },
    qualification: { qualifiedThreshold: 60, questions: [] },
    objections: [],
    followups: [
      { afterHours: 24, templateId: null, text: "Hallo {{vorname}}, ich wollte nur kurz nachhaken – hast du noch Fragen zu {{angebot}}?" },
      { afterHours: 72, templateId: null, text: "Hallo {{vorname}}, falls das Thema aktuell nicht passt, ist das völlig in Ordnung. Melde dich gern jederzeit." },
    ],
    booking: {
      enabled: false,
      connectionId: null,
      durationMinutes: 30,
      bufferMinutes: 15,
      leadTimeHours: 12,
      businessHours: { days: [1, 2, 3, 4, 5], from: "09:00", to: "17:00" },
      requireQualified: true,
      staffUserId: null,
      slotsToOffer: 2,
      horizonDays: 14,
      reminderHoursBefore: null,
      reminderTemplateId: null,
      confirmationTemplateId: null,
      inviteLead: true,
    },
    handoff: { atScore: null, notifyHotLeads: true },
    noShow: {
      enabled: false,
      delayHours: 2,
      templateId: null,
      text: "Hallo {{vorname}}, schade, dass es mit unserem Termin nicht geklappt hat. Sollen wir einen neuen Termin finden?",
    },
    offer: { name: "", description: "", priceText: "", benefits: [], sellingPoints: [], conditions: "" },
    knowledge: [],
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function mergeDefaults(base: unknown, override: unknown): unknown {
  if (override === undefined) return base;
  if (isPlainObject(base) && isPlainObject(override)) {
    const result: Record<string, unknown> = { ...base };
    for (const [key, value] of Object.entries(override)) result[key] = mergeDefaults(base[key], value);
    return result;
  }
  return override;
}

/** Gespeicherten Stand lesen: fehlende Felder aus den Standardwerten, dann prüfen. */
export function parseDefinition(raw: unknown, company?: string): SetterDefinition {
  const merged = mergeDefaults(defaultDefinition(company), raw);
  const parsed = definitionSchema.safeParse(merged);
  if (parsed.success) return parsed.data;
  // Unbrauchbarer Stand: lieber Standardwerte als ein Absturz; die Prüfung meldet es.
  return defaultDefinition(company);
}

export function activePhases(definition: SetterDefinition): SetterPhase[] {
  return definition.phases.filter((phase) => phase.enabled);
}

export function questionsOf(definition: SetterDefinition): QualificationQuestion[] {
  return definition.qualification.questions;
}

export type DefinitionCheck = { errors: string[]; warnings: string[] };

export type CheckContext = {
  templates: { id: string; status: string; name: string }[];
  calendarConnected: (connectionId: string | null) => boolean;
};

/** Prüfung vor Freigabe und Aktivierung (§4.2). Nur Fehler blockieren. */
export function checkDefinition(definition: SetterDefinition, context: CheckContext): DefinitionCheck {
  const errors: string[] = [];
  const warnings: string[] = [];
  const template = (id: string | null) => (id ? context.templates.find((entry) => entry.id === id) : undefined);
  const { identity, timing, booking } = definition;

  if (!identity.name.trim()) errors.push("Der Setter braucht einen Namen.");
  if (identity.maxLength < 80 || identity.maxLength > 1000) errors.push("Die Nachrichtenlänge muss zwischen 80 und 1000 Zeichen liegen.");
  if (activePhases(definition).length === 0) errors.push("Mindestens eine Gesprächsphase muss aktiv sein.");
  if (timing.businessHours.days.length === 0) errors.push("Es sind keine Versandtage ausgewählt.");
  if (!isValidTimeZone(timing.timezone)) errors.push(`Die Zeitzone „${timing.timezone}“ ist ungültig.`);
  if (!(parseClock(timing.businessHours.from) < parseClock(timing.businessHours.to))) {
    errors.push("Das Versandfenster muss vor seinem Ende beginnen.");
  }

  const companyInitiated = definition.triggers.sources.filter((source) => source !== "inbound_whatsapp");
  if (companyInitiated.length > 0) {
    const first = template(definition.firstMessage.templateId);
    if (!definition.firstMessage.templateId) errors.push("Für die Erstnachricht ist keine WhatsApp-Vorlage gewählt.");
    else if (!first) errors.push("Die Vorlage der Erstnachricht existiert nicht mehr.");
    else if (first.status !== "APPROVED") errors.push(`Die Vorlage der Erstnachricht („${first.name}“) ist noch nicht von Meta genehmigt.`);
  }
  if (definition.triggers.sources.length === 0) warnings.push("Keine Quelle aktiv: Der Setter startet bei keinem Lead.");

  definition.followups.forEach((followup, index) => {
    if (index > 0 && followup.afterHours <= definition.followups[index - 1].afterHours) {
      errors.push("Die Abstände der Follow-ups müssen streng steigen.");
    }
    const own = template(followup.templateId);
    if (!own || own.status !== "APPROVED") {
      warnings.push(`Follow-up ${index + 1} hat keine genehmigte Vorlage und geht nur innerhalb des 24-Stunden-Fensters raus.`);
    }
  });

  if (booking.enabled) {
    if (!booking.connectionId || !context.calendarConnected(booking.connectionId)) errors.push("Die Terminbuchung ist aktiv, aber kein Kalender verbunden.");
    if (booking.businessHours.days.length === 0) errors.push("Für die Terminbuchung sind keine Buchungstage gewählt.");
    const window = parseClock(booking.businessHours.to) - parseClock(booking.businessHours.from);
    if (!(window >= booking.durationMinutes)) errors.push("Das Buchungsfenster ist kürzer als die Termindauer.");
    if (booking.reminderHoursBefore && !booking.reminderTemplateId) {
      warnings.push("Für die Terminerinnerung ist keine Vorlage gewählt — es geht keine Erinnerung raus.");
    }
  }

  const threshold = definition.qualification.qualifiedThreshold;
  if (threshold < 0 || threshold > 100) errors.push("Die Schwelle „qualifiziert“ muss zwischen 0 und 100 liegen.");
  const atScore = definition.handoff.atScore;
  if (atScore !== null && (atScore < 1 || atScore > 100)) errors.push("Der Übergabepunkt muss zwischen 1 und 100 liegen.");
  if (atScore !== null && definition.qualification.questions.length === 0) {
    warnings.push("Ein Übergabepunkt ist gesetzt, aber es gibt keine Qualifizierungsfragen.");
  }
  const keys = definition.qualification.questions.map((question) => question.key);
  if (new Set(keys).size !== keys.length) errors.push("Jede Qualifizierungsfrage braucht einen eigenen Schlüssel.");

  if (definition.noShow.enabled) {
    const own = template(definition.noShow.templateId);
    if (!own || own.status !== "APPROVED") errors.push("Das No-Show-Nachfassen ist aktiv, aber ohne genehmigte Vorlage.");
    if (!booking.enabled) warnings.push("Das No-Show-Nachfassen ist aktiv, die Terminbuchung aber aus.");
  }
  return { errors, warnings };
}

/** Werte für die Vorlagen-Variablen (§6). */
export function templateValues(input: {
  firstName?: string | null;
  lastName?: string | null;
  offer?: string | null;
  campaign?: string | null;
  company?: string | null;
  /** Termin für {{termin_datum}} / {{termin_uhrzeit}} (Erinnerung, No-Show). */
  appointment?: { date: string; time: string } | null;
}): Record<(typeof TEMPLATE_VARIABLES)[number], string | null> {
  return {
    vorname: input.firstName ?? null,
    nachname: input.lastName ?? null,
    angebot: input.offer ?? null,
    kampagne: input.campaign ?? null,
    unternehmen: input.company ?? null,
    termin_datum: input.appointment?.date ?? null,
    termin_uhrzeit: input.appointment?.time ?? null,
  };
}
