import "server-only";
import { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/db";
import { assertPermission, type ActorContext } from "@/lib/context";
import { Conflict, NotFound, ValidationError } from "@/lib/api/errors";
import { writeAudit } from "@/lib/audit";
import { parseDefinition, templateValues, type SetterDefinition } from "@/lib/setter/definition";
import { computeQualification, renderTemplate } from "@/lib/setter/rules";
import { computeFreeSlots, type Slot } from "@/lib/setter/slots";
import {
  applyGuards,
  approvedTextsOf,
  bookingConfirmationMessage,
  handoffPointMessage,
  searchKnowledge,
} from "@/lib/setter/guards";
import {
  scenarioOf,
  type InsightInput,
  type SimulationCorrection,
  type SimulationEntry,
  type SimulationOutcome,
} from "@/lib/setter/simulation";
import { buildSetterAiInput, decideNextMessage } from "./ai";
import { ensureSetterConfig, getSetterOverview, saveSetterDraft } from "./config";
import { bookingEligible } from "./booking";

/**
 * Simulation & Training (Leitfaden §7.7). Vollständig isoliert: keine
 * WhatsApp-Nachricht, keine Kalenderabfrage, keine Buchung, kein Lead und
 * kein Gespräch. Dieselbe KI-Funktion und dieselben Schutzregeln wie im
 * Echtbetrieb; der Kalender ist simuliert (alle Zeiten frei).
 */

const SIMULATION_NOTE = "Simulation – es wird nichts gesendet, nichts gebucht und kein Lead angelegt.";

type TestLead = { firstName: string; company: string; answers: Record<string, string> };

async function definitionFor(organizationId: string, versionNo: number | null): Promise<{ definition: SetterDefinition; company: string }> {
  const config = await ensureSetterConfig(organizationId);
  const organization = await prisma.organization.findUnique({ where: { id: organizationId }, select: { name: true } });
  const company = organization?.name ?? "unserem Unternehmen";
  if (versionNo === null) return { definition: parseDefinition(config.draft, company), company };
  const version = await prisma.setterConfigVersion.findUnique({
    where: { setterConfigId_versionNo: { setterConfigId: config.id, versionNo } },
    select: { definition: true },
  });
  if (!version) throw NotFound("Diese Version gibt es nicht mehr.");
  return { definition: parseDefinition(version.definition, company), company };
}

function simulatedSlots(definition: SetterDefinition, now: Date, emptyCalendar: boolean): Slot[] {
  if (!definition.booking.enabled || emptyCalendar) return [];
  const booking = definition.booking;
  return computeFreeSlots({
    busy: [],
    now,
    rules: {
      durationMinutes: booking.durationMinutes,
      bufferMinutes: booking.bufferMinutes,
      leadTimeHours: booking.leadTimeHours,
      businessHours: booking.businessHours,
      slotsToOffer: booking.slotsToOffer,
      horizonDays: booking.horizonDays,
    },
    timeZone: definition.timing.timezone,
  });
}

function view(run: { id: string; versionNo: number | null; scenario: string; testLead: unknown; transcript: unknown; outcome: unknown; rating: number | null; corrections: unknown; createdAt: Date; updatedAt: Date }) {
  return {
    id: run.id,
    versionNo: run.versionNo,
    source: run.versionNo === null ? ("draft" as const) : ("published" as const),
    scenario: run.scenario,
    scenarioLabel: scenarioOf(run.scenario).label,
    testLead: (run.testLead ?? { firstName: "", company: "", answers: {} }) as TestLead,
    transcript: (run.transcript ?? []) as SimulationEntry[],
    outcome: run.outcome as SimulationOutcome,
    rating: run.rating,
    corrections: (run.corrections ?? []) as SimulationCorrection[],
    createdAt: run.createdAt.toISOString(),
    updatedAt: run.updatedAt.toISOString(),
  };
}
export type SimulationRunView = ReturnType<typeof view>;

export async function listSimulationRuns(ctx: ActorContext): Promise<SimulationRunView[]> {
  assertPermission(ctx, "setter.read");
  const runs = await prisma.setterSimulationRun.findMany({ where: { organizationId: ctx.organizationId }, orderBy: { createdAt: "desc" }, take: 20 });
  return runs.map(view);
}

async function loadRun(ctx: ActorContext, runId: string) {
  const run = await prisma.setterSimulationRun.findFirst({ where: { id: runId, organizationId: ctx.organizationId } });
  if (!run) throw NotFound("Simulation nicht gefunden.");
  return run;
}

export async function getSimulationRun(ctx: ActorContext, runId: string): Promise<SimulationRunView> {
  assertPermission(ctx, "setter.read");
  return view(await loadRun(ctx, runId));
}

export async function startSimulation(
  ctx: ActorContext,
  input: { source: "draft" | "published"; scenario: string; testLead: TestLead },
): Promise<SimulationRunView> {
  assertPermission(ctx, "setter.manage");
  const config = await ensureSetterConfig(ctx.organizationId);
  const versionNo = input.source === "published" ? config.publishedVersionNo : null;
  if (input.source === "published" && versionNo === null) throw ValidationError("Es gibt noch keine freigegebene Version — bitte den Entwurf simulieren.");
  const { definition, company } = await definitionFor(ctx.organizationId, versionNo);
  const scenario = scenarioOf(input.scenario);

  const template = definition.firstMessage.templateId
    ? await prisma.waTemplate.findFirst({ where: { id: definition.firstMessage.templateId, organizationId: ctx.organizationId }, select: { body: true } })
    : null;
  const first = renderTemplate(
    template?.body ?? definition.firstMessage.text,
    templateValues({ firstName: input.testLead.firstName || null, offer: definition.offer.name || null, company }),
    definition.firstMessage.fallbacks,
  ).text;
  const known = Object.fromEntries(Object.entries(input.testLead.answers).filter(([, value]) => value.trim()));
  const qualification = computeQualification(definition.qualification.questions, known, definition.qualification.qualifiedThreshold);
  const now = new Date().toISOString();
  const transcript: SimulationEntry[] = [
    { role: "system", text: `${SIMULATION_NOTE}${scenario.emptyCalendar ? " Simulierter Kalender ohne freie Zeiten." : ""}`, at: now },
    { role: "setter", text: first, at: now, meta: { plan: "first_message", phase: definition.phases.find((phase) => phase.enabled)?.key ?? null } },
  ];
  const outcome: SimulationOutcome = {
    state: "active",
    phase: definition.phases.find((phase) => phase.enabled)?.key ?? null,
    collected: {},
    score: qualification.score,
    qualificationStatus: qualification.status,
    offeredSlots: [],
    booked: null,
    handoverReason: null,
  };
  const run = await prisma.setterSimulationRun.create({
    data: {
      organizationId: ctx.organizationId,
      versionNo,
      scenario: scenario.key,
      testLead: input.testLead as unknown as Prisma.InputJsonValue,
      transcript: transcript as unknown as Prisma.InputJsonValue,
      outcome: outcome as unknown as Prisma.InputJsonValue,
      createdById: ctx.userId,
    },
  });
  return view(run);
}

/** Eine Nachricht des Testleads verarbeiten — wie `replyJob`, nur ohne Außenwirkung. */
export async function simulateTurn(ctx: ActorContext, runId: string, input: { text: string }): Promise<SimulationRunView> {
  assertPermission(ctx, "setter.manage");
  const run = await loadRun(ctx, runId);
  const current = view(run);
  if (current.outcome.state !== "active") throw Conflict("Diese Simulation ist beendet. Bitte eine neue starten.");
  const { definition, company } = await definitionFor(ctx.organizationId, run.versionNo);
  const scenario = scenarioOf(run.scenario);
  const now = new Date();
  const at = now.toISOString();
  const transcript = [...current.transcript, { role: "lead", text: input.text, at } as SimulationEntry];
  const outcome: SimulationOutcome = { ...current.outcome, collected: { ...current.outcome.collected } };

  const known = { ...Object.fromEntries(Object.entries(current.testLead.answers).filter(([, value]) => value.trim())), ...outcome.collected };
  const eligible = bookingEligible(definition, outcome.qualificationStatus);
  const available = eligible ? simulatedSlots(definition, now, scenario.emptyCalendar) : [];
  const offered = outcome.offeredSlots;
  const knowledge = searchKnowledge(definition.knowledge, input.text);
  const lastSetter = [...current.transcript].reverse().find((entry) => entry.role === "setter");

  const aiInput = buildSetterAiInput({
    definition,
    company,
    lead: { firstName: current.testLead.firstName || null, company: current.testLead.company || null, qualificationStatus: outcome.qualificationStatus, score: outcome.score },
    known,
    phase: outcome.phase,
    pendingQuestionKey: lastSetter?.meta?.askedKey ?? null,
    booking: { eligible, available, offered },
    knowledge,
    history: transcript
      .filter((entry) => entry.role !== "system")
      .slice(-30)
      .map((entry) => ({ role: entry.role === "lead" ? "lead" : "setter", text: entry.text, at: entry.at })),
    lastLeadMessage: input.text,
    reengagement: null,
    now,
  });
  const ai = await decideNextMessage(aiInput, definition);
  const guarded = applyGuards({
    decision: ai.decision,
    decisionError: ai.error,
    lastLeadMessage: input.text,
    definition,
    currentPhase: outcome.phase,
    approvedTexts: approvedTextsOf(definition, knowledge),
    booking: { enabled: definition.booking.enabled, eligible, available, offered },
  });

  for (const entry of guarded.extracted) outcome.collected[entry.key] = entry.value;
  const qualification = computeQualification(
    definition.qualification.questions,
    { ...known, ...outcome.collected },
    definition.qualification.qualifiedThreshold,
  );
  outcome.score = qualification.score;
  outcome.qualificationStatus = qualification.status;
  outcome.phase = guarded.phase;
  const meta: SimulationEntry["meta"] = {
    intent: guarded.intent,
    phase: guarded.phase,
    askedKey: guarded.askedKey,
    model: ai.model,
    sandbox: ai.sandbox,
    score: qualification.score,
    qualificationStatus: qualification.status,
    extracted: guarded.extracted,
  };
  const address = definition.identity.address;
  const plan = guarded.plan;

  if (plan.kind === "opt_out") {
    outcome.state = "opt_out";
    transcript.push({ role: "system", text: "Opt-out erkannt: Im Echtbetrieb kommt die Nummer auf die Sperrliste, der Lead bekommt einen Kontaktstopp und es geht keine Nachricht mehr raus.", at, meta: { ...meta, plan: "opt_out" } });
  } else if (plan.kind === "handover") {
    outcome.state = "handover";
    outcome.handoverReason = plan.reason;
    const extra = plan.meta as { draft?: string; claimIssues?: string[] } | undefined;
    transcript.push({ role: "setter", text: plan.text, at, meta: { ...meta, plan: "handover", reason: plan.reason, draft: extra?.draft, claimIssues: extra?.claimIssues } });
    transcript.push({ role: "system", text: `Übergabe an einen Menschen: ${plan.reason}. Im Echtbetrieb pausiert die KI und das Team wird benachrichtigt.`, at });
  } else if (plan.kind === "book") {
    outcome.state = "booked";
    outcome.booked = { start: plan.slot.start, label: plan.slot.label };
    outcome.offeredSlots = [];
    transcript.push({ role: "setter", text: bookingConfirmationMessage(address, plan.slot.label), at, meta: { ...meta, plan: "book" } });
    transcript.push({ role: "system", text: `Termin simuliert gebucht (${plan.slot.label}) — kein Kalendereintrag.`, at });
  } else {
    const atScore = definition.handoff.atScore;
    if (atScore !== null && qualification.score !== null && qualification.score >= atScore && qualification.status !== "not_qualified") {
      outcome.state = "handover";
      outcome.handoverReason = `Übergabepunkt erreicht (Score ${qualification.score} von mindestens ${atScore})`;
      transcript.push({ role: "setter", text: handoffPointMessage(address), at, meta: { ...meta, plan: "handoff_point" } });
      transcript.push({ role: "system", text: `${outcome.handoverReason} – Übergabe an den Vertrieb.`, at });
    } else if (plan.kind === "send") {
      if (plan.offeredSlots) outcome.offeredSlots = plan.offeredSlots;
      transcript.push({ role: "setter", text: plan.text, at, meta: { ...meta, plan: plan.offeredSlots ? "offer_slots" : "send" } });
    } else {
      transcript.push({ role: "system", text: "Keine Antwort nötig — der Setter schreibt nichts.", at, meta: { ...meta, plan: "none" } });
    }
  }
  if (ai.error) transcript.push({ role: "system", text: `KI-Hinweis: ${ai.error}`, at });

  const updated = await prisma.setterSimulationRun.update({
    where: { id: run.id },
    data: { transcript: transcript as unknown as Prisma.InputJsonValue, outcome: outcome as unknown as Prisma.InputJsonValue },
  });
  return view(updated);
}

export async function rateSimulation(
  ctx: ActorContext,
  runId: string,
  input: { rating?: number | null; correction?: { index: number; better: string } },
): Promise<SimulationRunView> {
  assertPermission(ctx, "setter.manage");
  const run = await loadRun(ctx, runId);
  const current = view(run);
  const corrections = [...current.corrections];
  if (input.correction) {
    const entry = current.transcript[input.correction.index];
    if (!entry || entry.role !== "setter") throw ValidationError("Korrekturen gibt es nur zu Nachrichten des Setters.");
    const filtered = corrections.filter((item) => item.index !== input.correction!.index);
    filtered.push({ index: input.correction.index, better: input.correction.better, at: new Date().toISOString(), byName: ctx.name ?? null });
    corrections.splice(0, corrections.length, ...filtered.sort((a, b) => a.index - b.index));
  }
  const updated = await prisma.setterSimulationRun.update({
    where: { id: run.id },
    data: {
      ...(input.rating !== undefined ? { rating: input.rating } : {}),
      ...(input.correction ? { corrections: corrections as unknown as Prisma.InputJsonValue } : {}),
    },
  });
  return view(updated);
}

/** „Erkenntnis übernehmen“: schreibt in den Entwurf — wirkt erst nach Freigabe. */
export async function applySimulationInsight(ctx: ActorContext, input: InsightInput) {
  assertPermission(ctx, "setter.manage");
  const overview = await getSetterOverview(ctx);
  const draft = structuredClone(overview.draft);
  if (input.kind === "objection") {
    const existing = draft.objections.findIndex((entry) => entry.objection.toLowerCase() === input.objection.toLowerCase());
    if (existing >= 0) draft.objections[existing] = { objection: input.objection, response: input.response };
    else draft.objections.push({ objection: input.objection, response: input.response });
  } else {
    const list = input.kind === "allowed" ? draft.rules.allowed : draft.rules.forbidden;
    if (!list.includes(input.text)) list.push(input.text);
  }
  const saved = await saveSetterDraft(ctx, { definition: draft, expectedRevision: input.expectedRevision });
  await writeAudit(ctx, { action: "setter.insight_applied", entityType: "SetterConfig", after: { kind: input.kind } });
  return saved;
}
