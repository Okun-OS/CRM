import { z } from "zod";

/** Reaktivierung von Bestandsleads (Leitfaden §7.14) — Segmente, Gründe, Eingaben. */

export const REACTIVATION_SEGMENTS = {
  not_reached: "Nie erreicht (angeschrieben, nie geantwortet)",
  no_appointment: "Ohne Termin",
  no_show: "No-Show (letzten Termin verpasst, seitdem keiner)",
} as const;
export type ReactivationSegment = keyof typeof REACTIVATION_SEGMENTS;

export const REACTIVATION_SKIP_REASONS = {
  appointment_upcoming: "Künftiger Termin",
  opted_out: "Früher abgemeldet (Opt-out)",
  conversation_paused: "Gespräch pausiert oder gestoppt",
  recently_contacted: "Innerhalb des Mindestalters angeschrieben",
  no_phone: "Keine Telefonnummer",
  no_opt_in: "Kein WhatsApp-Opt-in",
  suppressed: "Rufnummer auf der Sperrliste",
  limit: "Über der Höchstzahl",
  already_queued: "Bereits eingeplant",
} as const;
export type ReactivationSkipReason = keyof typeof REACTIVATION_SKIP_REASONS;

export const reactivationCriteriaSchema = z.object({
  segment: z.enum(["not_reached", "no_appointment", "no_show"]),
  minAgeDays: z.number().int().min(7, "Mindestens 7 Tage").max(730, "Höchstens 730 Tage").default(14),
  maxLeads: z.number().int().min(1).max(500, "Höchstens 500 Leads").default(100),
});
export type ReactivationCriteria = z.infer<typeof reactivationCriteriaSchema>;

export const reactivationStartSchema = reactivationCriteriaSchema.extend({
  templateId: z.string().min(1, "Bitte eine genehmigte Vorlage wählen."),
  confirm: z.literal(true, { message: "Bitte den Start ausdrücklich bestätigen." }),
});
