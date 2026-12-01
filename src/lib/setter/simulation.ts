import { z } from "zod";

/**
 * Simulation & Training (Leitfaden §7.7): Szenarien, Verlaufsformat und
 * Eingaben. Gilt in Browser und Server gleich.
 */

export const SIMULATION_SCENARIOS = [
  {
    key: "interested",
    label: "Interessiert",
    lines: [
      "Ja, gerne!",
      "Wir möchten unseren Vertrieb effizienter aufstellen.",
      "Wir sind etwa 40 Mitarbeitende und wollen im nächsten Quartal starten.",
      "Ja, ein Termin wäre gut.",
      "Der erste Vorschlag passt mir.",
    ],
    emptyCalendar: false,
  },
  {
    key: "skeptical",
    label: "Skeptisch",
    lines: ["Woher haben Sie meine Nummer?", "Ich bin mir nicht sicher, ob das für uns passt.", "Was unterscheidet euch von anderen Anbietern?"],
    emptyCalendar: false,
  },
  {
    key: "not_qualified",
    label: "Nicht qualifiziert",
    lines: ["Hallo", "Ich schaue mich nur privat um.", "Ein Budget gibt es dafür nicht."],
    emptyCalendar: false,
  },
  { key: "price", label: "Preisfrage", lines: ["Was kostet das?", "Gibt es einen Rabatt?"], emptyCalendar: false },
  { key: "opt_out", label: "Opt-out", lines: ["Bitte keine Nachrichten mehr."], emptyCalendar: false },
  { key: "no_slots", label: "Termin nicht frei", lines: ["Ja, gerne einen Termin.", "Geht auch ein anderer Tag?"], emptyCalendar: true },
  { key: "custom", label: "Eigener Dialog", lines: [], emptyCalendar: false },
] as const;

export type SimulationScenarioKey = (typeof SIMULATION_SCENARIOS)[number]["key"];

export function scenarioOf(key: string) {
  return SIMULATION_SCENARIOS.find((scenario) => scenario.key === key) ?? SIMULATION_SCENARIOS[SIMULATION_SCENARIOS.length - 1];
}

export type SimulationEntry = {
  role: "lead" | "setter" | "system";
  text: string;
  at: string;
  meta?: {
    intent?: string | null;
    phase?: string | null;
    askedKey?: string | null;
    plan?: string;
    reason?: string;
    /** Von den Schutzregeln verworfener KI-Entwurf */
    draft?: string;
    claimIssues?: string[];
    model?: string;
    sandbox?: boolean;
    score?: number | null;
    qualificationStatus?: string;
    extracted?: { key: string; value: string }[];
  };
};

export type SimulationState = "active" | "opt_out" | "handover" | "booked";

export type SimulationOutcome = {
  state: SimulationState;
  phase: string | null;
  collected: Record<string, string>;
  score: number | null;
  qualificationStatus: string;
  offeredSlots: { id: string; start: string; end: string; label: string }[];
  booked: { start: string; label: string } | null;
  handoverReason: string | null;
};

export type SimulationCorrection = { index: number; better: string; at: string; byName: string | null };

export const simulationStartSchema = z.object({
  source: z.enum(["draft", "published"]).default("draft"),
  scenario: z.string().max(40).default("custom"),
  testLead: z
    .object({
      firstName: z.string().trim().max(80).default("Mia"),
      company: z.string().trim().max(120).default(""),
      answers: z.record(z.string().max(40), z.string().max(300)).default({}),
    })
    .default({ firstName: "Mia", company: "", answers: {} }),
});

export const simulationTurnSchema = z.object({ text: z.string().trim().min(1, "Bitte eine Nachricht eingeben.").max(1000) });

export const simulationFeedbackSchema = z.object({
  rating: z.number().int().min(1).max(5).nullable().optional(),
  correction: z.object({ index: z.number().int().min(0), better: z.string().trim().min(1).max(1000) }).optional(),
});

export const insightSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("objection"), objection: z.string().trim().min(1).max(300), response: z.string().trim().min(1).max(1000), expectedRevision: z.number().int() }),
  z.object({ kind: z.literal("allowed"), text: z.string().trim().min(1).max(500), expectedRevision: z.number().int() }),
  z.object({ kind: z.literal("forbidden"), text: z.string().trim().min(1).max(500), expectedRevision: z.number().int() }),
]);
export type InsightInput = z.infer<typeof insightSchema>;
