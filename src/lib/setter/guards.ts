import { z } from "zod";
import { detectHumanRequest, detectOptOut, findUnapprovedClaims, truncateMessage } from "./rules";
import { activePhases, type SetterDefinition } from "./definition";
import { slotListText, type Slot } from "./slots";

/**
 * Was die KI entscheidet und was der Server daraus macht (Leitfaden §8.3,
 * §8.4). Die KI liefert nur JSON; senden, buchen, Opt-out und Übergabe setzt
 * der Server deterministisch um — im Echtbetrieb und in der Simulation gleich.
 */

export const INTENTS = ["continue", "offer_slots", "book_slot", "handover", "opt_out", "close"] as const;

export const decisionSchema = z.object({
  reply: z.string().max(3000),
  intent: z.enum(INTENTS),
  phase: z.string().max(40),
  extracted: z.array(z.object({ key: z.string().max(40), value: z.string().max(300) })).max(15),
  askedKey: z.string().max(40).nullable(),
  bookSlotId: z.string().max(20).nullable(),
  handoverReason: z.string().max(300).nullable(),
});

export type SetterDecision = z.infer<typeof decisionSchema>;

/** Das an die API gesendete Schema — ohne Grenzen, die strukturierte Ausgaben nicht kennen (die prüft der Server). */
export const decisionJsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["reply", "intent", "phase", "extracted", "askedKey", "bookSlotId", "handoverReason"],
  properties: {
    reply: { type: "string", description: "Nachricht an den Lead, höchstens 3000 Zeichen. Leer bei opt_out." },
    intent: { type: "string", enum: [...INTENTS] },
    phase: { type: "string", description: "Schlüssel der Gesprächsphase nach dieser Antwort (höchstens 40 Zeichen)." },
    extracted: {
      type: "array",
      description: "Antworten des Leads auf Qualifizierungsfragen, höchstens 15 Einträge.",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["key", "value"],
        properties: {
          key: { type: "string", description: "Schlüssel der Frage (höchstens 40 Zeichen)." },
          value: { type: "string", description: "Antwort (höchstens 300 Zeichen)." },
        },
      },
    },
    askedKey: { type: ["string", "null"], description: "Schlüssel der gestellten Qualifizierungsfrage oder null." },
    bookSlotId: { type: ["string", "null"], description: "id des gewählten angebotenen Termins oder null." },
    handoverReason: { type: ["string", "null"], description: "Kurzer Grund bei handover, sonst null." },
  },
} as const;

export type GuardInput = {
  decision: SetterDecision | null;
  /** Grund, falls die KI nicht auswertbar war. */
  decisionError?: string | null;
  lastLeadMessage: string;
  definition: SetterDefinition;
  currentPhase: string | null;
  /** Freigegebene Texte: Angebot, Wissen, Einwände, zulässige Aussagen, Preisgrenzen. */
  approvedTexts: string[];
  booking: { enabled: boolean; eligible: boolean; available: Slot[]; offered: Slot[] };
};

export type GuardPlan =
  | { kind: "opt_out" }
  | { kind: "handover"; reason: string; text: string; meta?: Record<string, unknown> }
  | { kind: "book"; slot: Slot }
  | { kind: "send"; text: string; offeredSlots: Slot[] | null }
  | { kind: "none" };

export type GuardResult = {
  plan: GuardPlan;
  phase: string | null;
  askedKey: string | null;
  extracted: { key: string; value: string }[];
  intent: string | null;
};

export function handoverMessage(address: "du" | "sie"): string {
  return address === "sie"
    ? "Vielen Dank! Ich gebe Ihr Anliegen an eine Kollegin bzw. einen Kollegen weiter, die oder der sich hier im Chat bei Ihnen meldet."
    : "Danke dir! Ich gebe dein Anliegen an eine Kollegin bzw. einen Kollegen weiter, die oder der sich hier im Chat bei dir meldet.";
}

/** Text beim Erreichen des Übergabepunkts (§7.9). */
export function handoffPointMessage(address: "du" | "sie"): string {
  return address === "sie"
    ? "Vielen Dank für Ihre Antworten – das klingt sehr passend! Damit Sie die beste Beratung bekommen, übernimmt ab hier eine Kollegin bzw. ein Kollege aus unserem Vertrieb und meldet sich in Kürze bei Ihnen."
    : "Danke für deine Antworten – das klingt sehr passend! Damit du die beste Beratung bekommst, übernimmt ab hier eine Kollegin bzw. ein Kollege aus unserem Vertrieb und meldet sich in Kürze bei dir.";
}

/** Buchungsbestätigung im Chat (§7.11). */
export function bookingConfirmationMessage(address: "du" | "sie", slotLabelText: string): string {
  return `${address === "sie" ? "Ihr" : "Dein"} Termin ist bestätigt: ${slotLabelText.replace(/ Uhr$/, "")} Uhr. Wir freuen uns auf das Gespräch!`;
}

export function approvedTextsOf(definition: SetterDefinition, knowledge: { title: string; content: string }[]): string[] {
  const offer = definition.offer;
  return [
    offer.priceText,
    offer.conditions,
    offer.description,
    ...offer.benefits,
    ...offer.sellingPoints,
    ...knowledge.map((entry) => `${entry.title}\n${entry.content}`),
    ...definition.objections.map((entry) => entry.response),
    ...definition.rules.allowed,
    definition.rules.priceLimits,
  ].filter((text) => text && text.trim());
}

/** Schutzregeln in der Reihenfolge von §8.4. */
export function applyGuards(input: GuardInput): GuardResult {
  const { definition, decision } = input;
  const address = definition.identity.address;
  const maxLength = definition.identity.maxLength;
  const questionKeys = new Set(definition.qualification.questions.map((question) => question.key));
  const phases = new Set(activePhases(definition).map((phase) => phase.key));

  const extracted = (decision?.extracted ?? []).filter((entry) => questionKeys.has(entry.key) && entry.value.trim()).map((entry) => ({ key: entry.key, value: entry.value.trim() }));
  const phase = decision && phases.has(decision.phase) ? decision.phase : input.currentPhase;
  const askedKey = decision?.askedKey && questionKeys.has(decision.askedKey) ? decision.askedKey : null;
  const base = { phase, askedKey, extracted, intent: decision?.intent ?? null };

  // 1. Opt-out per Regel oder KI
  if (detectOptOut(input.lastLeadMessage) || decision?.intent === "opt_out") return { ...base, plan: { kind: "opt_out" } };
  // Nicht auswertbar → nie Ungeprüftes senden
  if (!decision) {
    return { ...base, plan: { kind: "handover", reason: input.decisionError ?? "KI-Antwort war nicht auswertbar", text: handoverMessage(address) } };
  }
  // 2. Wunsch nach Mensch / Beschwerde per Regel
  if (detectHumanRequest(input.lastLeadMessage) && decision.intent !== "handover") {
    return { ...base, plan: { kind: "handover", reason: "Wunsch nach einem Menschen oder Beschwerde", text: handoverMessage(address) } };
  }
  // 3. Nicht freigegebene Aussagen
  const issues = findUnapprovedClaims(decision.reply, input.approvedTexts);
  if (issues.length) {
    return {
      ...base,
      plan: {
        kind: "handover",
        reason: "Nicht freigegebene Aussage im KI-Entwurf",
        text: handoverMessage(address),
        meta: { draft: decision.reply, claimIssues: issues },
      },
    };
  }
  // 4. Übergabe durch die KI
  if (decision.intent === "handover") {
    const text = decision.reply.trim() ? truncateMessage(decision.reply.trim(), maxLength) : handoverMessage(address);
    return { ...base, plan: { kind: "handover", reason: decision.handoverReason?.trim() || "Übergabe durch den Setter", text } };
  }
  // 5. Termin buchen — nur aus angebotenen Slots
  if (decision.intent === "book_slot") {
    const slot = input.booking.offered.find((entry) => entry.id === decision.bookSlotId);
    if (slot && input.booking.enabled) return { ...base, plan: { kind: "book", slot } };
    if (input.booking.offered.length) {
      const intro = address === "sie" ? "Welchen der folgenden Termine möchten Sie nehmen?" : "Welchen der folgenden Termine möchtest du nehmen?";
      const list = slotListText(input.booking.offered, address).split("\n").slice(0, -1).join("\n");
      return { ...base, plan: { kind: "send", text: `${intro}\n${list}`, offeredSlots: input.booking.offered } };
    }
  }
  // 6. Termine anbieten
  if (decision.intent === "offer_slots") {
    if (!input.booking.eligible) {
      if (decision.reply.trim()) return { ...base, plan: { kind: "send", text: truncateMessage(decision.reply.trim(), maxLength), offeredSlots: null } };
      return { ...base, plan: { kind: "handover", reason: "Terminwunsch, Buchung für diesen Lead nicht freigegeben", text: handoverMessage(address) } };
    }
    if (!input.booking.available.length) {
      return { ...base, plan: { kind: "handover", reason: "Kein freier Termin im Buchungszeitraum", text: handoverMessage(address) } };
    }
    const lead = decision.reply.trim()
      ? truncateMessage(decision.reply.trim(), Math.max(80, maxLength - 200))
      : address === "sie"
        ? "Gern! Diese Termine sind aktuell frei:"
        : "Gern! Diese Termine sind aktuell frei:";
    return { ...base, plan: { kind: "send", text: `${lead}\n${slotListText(input.booking.available, address)}`, offeredSlots: input.booking.available } };
  }
  // 7. Leer → nichts senden, sonst kürzen
  if (!decision.reply.trim()) return { ...base, plan: { kind: "none" } };
  return { ...base, plan: { kind: "send", text: truncateMessage(decision.reply.trim(), maxLength), offeredSlots: null } };
}

/** Einfache Suche in der Wissensbasis: die passendsten Einträge zur letzten Nachricht (höchstens 6). */
export function searchKnowledge(knowledge: { title: string; content: string }[], query: string, limit = 6) {
  const words = query
    .toLowerCase()
    .split(/[^a-z0-9äöüß]+/)
    .filter((word) => word.length > 3);
  if (!words.length) return knowledge.slice(0, limit);
  return knowledge
    .map((entry) => {
      const text = `${entry.title} ${entry.content}`.toLowerCase();
      return { entry, score: words.reduce((sum, word) => sum + (text.includes(word) ? 1 : 0), 0) };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((item) => item.entry);
}
