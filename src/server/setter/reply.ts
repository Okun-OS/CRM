import "server-only";
import { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/db";
import { logInfo } from "@/lib/logger";
import { enqueue } from "@/server/jobs/queue";
import { updateLead } from "@/server/services/leads";
import { computeQualification, detectAppointmentChange } from "@/lib/setter/rules";
import { activePhases, type SetterDefinition } from "@/lib/setter/definition";
import { applyGuards, approvedTextsOf, searchKnowledge, type GuardResult } from "@/lib/setter/guards";
import type { Slot } from "@/lib/setter/slots";
import { resolveSetter } from "./config";
import { setterSystemContext } from "./context";
import { decideNextMessage, type SetterAiInput } from "./ai";
import { advanceLeadStatus, upcomingAppointment } from "./lead-state";
import { conversationRecipients, notifyUsers } from "./notify";
import { executeOptOut, handover, knownAnswers, lockConversation, queueAiMessage, setterTimeline } from "./engine";
import { bookSlot, bookingEligible, freeSlotsFor, handleAppointmentChange } from "./booking";

/**
 * KI-Antwort auf Nachrichten des Leads (Leitfaden §7.6, §7.8, §7.9).
 * Die KI entscheidet, der Server erzwingt: Schutzregeln (§8.4), Buchung nur
 * aus angebotenen Slots, keine veraltete Antwort, wenn inzwischen eine neue
 * Nachricht kam.
 */

function slotsOf(value: unknown): Slot[] {
  return Array.isArray(value) ? (value as Slot[]).filter((slot) => slot && typeof slot.id === "string") : [];
}

export async function replyJob(payload: { conversationId: string }): Promise<string> {
  const conversation = await prisma.waConversation.findUnique({ where: { id: payload.conversationId } });
  if (!conversation || conversation.status !== "OPEN" || conversation.aiState !== "ACTIVE" || conversation.optOutAt) return "inactive";
  const setter = await resolveSetter(conversation.organizationId);
  if (!setter?.active) return "setter_inactive";
  const definition = setter.definition;

  const history = await prisma.waMessage.findMany({
    where: { conversationId: conversation.id, OR: [{ direction: "IN" }, { status: { in: ["SENT", "DELIVERED", "READ", "QUEUED", "SENDING"] } }] },
    orderBy: { createdAt: "desc" },
    take: 30,
  });
  history.reverse();
  const last = history.at(-1);
  if (!last || last.direction !== "IN") return "nothing_to_answer";
  const lastInboundAt = conversation.lastInboundAt;
  const lastLeadMessage = last.body;

  const lead = conversation.leadId ? await prisma.lead.findUnique({ where: { id: conversation.leadId } }) : null;
  const known = knownAnswers(lead?.answers, conversation.collected);
  const lastSetter = [...history].reverse().find((message) => message.direction === "OUT" && message.author !== "user");
  const lastSetterMeta = (lastSetter?.meta ?? {}) as Record<string, unknown>;
  const reengagement = lastSetter?.purpose === "no_show_followup" ? "no_show" : lastSetter?.purpose === "reactivation" ? "reactivation" : null;

  // §7.12: Absage/Umbuchung eines künftigen Termins — deterministisch, ohne KI.
  const appointment = await upcomingAppointment(conversation.organizationId, conversation.leadId);
  if (appointment) {
    const change = detectAppointmentChange(lastLeadMessage);
    if (change) {
      await handleAppointmentChange({ conversationId: conversation.id, appointmentId: appointment.id, change, basedOnInboundId: last.id });
      return `appointment_${change}`;
    }
  }

  const eligible = bookingEligible(definition, lead?.qualificationStatus ?? null);
  const offered = slotsOf(conversation.offeredSlots);
  const rescheduleFrom = conversation.rescheduleMeetingId
    ? await prisma.meeting.findUnique({ where: { id: conversation.rescheduleMeetingId }, select: { startAt: true } })
    : null;
  const available = eligible ? await freeSlotsFor(conversation.organizationId, definition, { excludeStarts: rescheduleFrom ? [rescheduleFrom.startAt] : [] }) : [];
  const knowledge = searchKnowledge(definition.knowledge, lastLeadMessage);
  const questions = definition.qualification.questions;

  const input: SetterAiInput = {
    now: new Date().toISOString(),
    company: setter.company,
    campaign: null,
    offer: definition.offer.name || definition.offer.description ? definition.offer : null,
    lead: { firstName: lead?.firstName ?? null, company: lead?.companyName ?? null, qualificationStatus: lead?.qualificationStatus ?? null, score: lead?.score ?? null },
    known,
    questions: questions.map((question) => ({ key: question.key, label: question.label, required: question.required, answered: Boolean(known[question.key]) })),
    missingQuestions: questions.filter((question) => !known[question.key]).map((question) => ({ key: question.key, label: question.label, required: question.required })),
    pendingQuestionKey: typeof lastSetterMeta.askedKey === "string" ? lastSetterMeta.askedKey : null,
    objections: definition.objections,
    knowledge: knowledge.map((entry) => ({ title: entry.title, content: entry.content, source: "Setter-Wissen" })),
    phase: conversation.phase,
    booking: {
      enabled: definition.booking.enabled,
      eligible,
      available: available.map((slot) => ({ id: slot.id, label: slot.label })),
      offered: offered.map((slot) => ({ id: slot.id, label: slot.label })),
    },
    history: history.map((message) => ({
      role: message.direction === "IN" ? "lead" : message.author === "user" ? "mitarbeiter" : "setter",
      text: message.body,
      at: (message.sentAt ?? message.createdAt).toISOString(),
    })),
    lastLeadMessage,
    address: definition.identity.address,
    reengagement,
  };

  const ai = await decideNextMessage(input, definition);
  const guarded = applyGuards({
    decision: ai.decision,
    decisionError: ai.error,
    lastLeadMessage,
    definition,
    currentPhase: conversation.phase,
    approvedTexts: approvedTextsOf(definition, knowledge),
    booking: { enabled: definition.booking.enabled, eligible, available, offered },
  });
  const metaBase = {
    model: ai.model,
    isSandbox: ai.sandbox,
    intent: guarded.intent,
    phase: guarded.phase,
    basedOnInboundAt: lastInboundAt?.toISOString() ?? null,
    askedKey: guarded.askedKey,
    setterVersionNo: setter.versionNo,
  };

  if (guarded.plan.kind === "opt_out") {
    await executeOptOut(conversation.id);
    return "opt_out";
  }

  // Buchung (außerhalb der Transaktion — externer Aufruf)
  let booked: Awaited<ReturnType<typeof bookSlot>> | null = null;
  if (guarded.plan.kind === "book") {
    booked = await bookSlot({ conversationId: conversation.id, slot: guarded.plan.slot, definition, company: setter.company });
  }

  // Neuere Nachricht eingegangen und nicht gebucht → frische Antwort statt veralteter.
  const stillCurrent = await prisma.$transaction(async (tx) => {
    await lockConversation(tx, conversation.id);
    const fresh = await tx.waConversation.findUniqueOrThrow({ where: { id: conversation.id } });
    if (fresh.aiState !== "ACTIVE" || fresh.optOutAt || fresh.status !== "OPEN") return "inactive" as const;
    if (!booked && fresh.lastInboundAt && lastInboundAt && fresh.lastInboundAt.getTime() > lastInboundAt.getTime()) return "stale" as const;
    return "ok" as const;
  });
  if (stillCurrent === "inactive") return "inactive";
  if (stillCurrent === "stale") {
    await enqueue("setter.reply", { conversationId: conversation.id }, { runAt: new Date(Date.now() + 1_000), singletonKey: `wa-reply:${conversation.id}`, maxAttempts: 3, priority: 5, organizationId: conversation.organizationId });
    return "stale";
  }

  // §7.8 Antworten übernehmen, Score neu berechnen
  const qualification = await applyAnswers(conversation.id, lead, guarded.extracted, definition);

  // Phase
  await updatePhase(conversation.id, guarded.phase);

  if (guarded.plan.kind === "handover") {
    await handover(conversation.id, guarded.plan.reason, { message: guarded.plan.text, meta: guarded.plan.meta, basedOnInboundAt: last.id });
    return "handover";
  }

  // §7.9 Hot Lead und Übergabepunkt
  const bookedNow = booked?.kind === "booked";
  await updateHotLead(conversation.id, definition, qualification, bookedNow);
  const atScore = definition.handoff.atScore;
  if (!bookedNow && atScore !== null && qualification && qualification.score !== null && qualification.score >= atScore && qualification.status !== "not_qualified") {
    const text =
      definition.identity.address === "sie"
        ? "Vielen Dank für Ihre Antworten – das klingt sehr passend! Damit Sie die beste Beratung bekommen, übernimmt ab hier eine Kollegin bzw. ein Kollege aus unserem Vertrieb und meldet sich in Kürze bei Ihnen."
        : "Danke für deine Antworten – das klingt sehr passend! Damit du die beste Beratung bekommst, übernimmt ab hier eine Kollegin bzw. ein Kollege aus unserem Vertrieb und meldet sich in Kürze bei dir.";
    await handover(conversation.id, `Übergabepunkt erreicht (Score ${qualification.score} von mindestens ${atScore}) – Übergabe an den Vertrieb`, {
      message: text,
      basedOnInboundAt: last.id,
    });
    return "handoff_point";
  }

  if (booked) {
    if (booked.kind === "failed") {
      await handover(conversation.id, booked.reason, { message: handoverTextFor(definition), basedOnInboundAt: last.id });
      return "booking_failed";
    }
    // Bestätigung bzw. Alternativen stellt die Buchung selbst ein.
    return booked.kind;
  }

  if (guarded.plan.kind === "none") return "nothing";
  if (guarded.plan.kind !== "send") return guarded.plan.kind;
  const plan = guarded.plan;
  await queueAiMessage({
    conversationId: conversation.id,
    organizationId: conversation.organizationId,
    idempotencyKey: `reply:${conversation.id}:${last.id}`,
    text: plan.text,
    meta: { ...metaBase, offeredSlots: plan.offeredSlots ?? undefined },
  });
  if (plan.offeredSlots) {
    await prisma.waConversation.update({ where: { id: conversation.id }, data: { offeredSlots: plan.offeredSlots as unknown as Prisma.InputJsonValue } });
  }
  logInfo("setter.reply_queued", { conversationId: conversation.id, intent: guarded.intent });
  return "queued";
}

function handoverTextFor(definition: SetterDefinition): string {
  return definition.identity.address === "sie"
    ? "Vielen Dank! Ich gebe Ihr Anliegen an eine Kollegin bzw. einen Kollegen weiter, die oder der sich hier im Chat bei Ihnen meldet."
    : "Danke dir! Ich gebe dein Anliegen an eine Kollegin bzw. einen Kollegen weiter, die oder der sich hier im Chat bei dir meldet.";
}

async function updatePhase(conversationId: string, phase: string | null): Promise<void> {
  if (!phase) return;
  const conversation = await prisma.waConversation.findUniqueOrThrow({ where: { id: conversationId }, select: { phase: true, phaseHistory: true } });
  if (conversation.phase === phase) return;
  const history = Array.isArray(conversation.phaseHistory) ? (conversation.phaseHistory as unknown[]) : [];
  await prisma.waConversation.update({
    where: { id: conversationId },
    data: { phase, phaseHistory: [...history, { phase, at: new Date().toISOString() }] as Prisma.InputJsonValue },
  });
}

type QualificationState = { score: number | null; status: string } | null;

/** §7.8: im Chat erfasste Antworten übernehmen und den Score neu berechnen. */
async function applyAnswers(
  conversationId: string,
  lead: Awaited<ReturnType<typeof prisma.lead.findUnique>>,
  extracted: { key: string; value: string }[],
  definition: SetterDefinition,
): Promise<QualificationState> {
  const conversation = await prisma.waConversation.findUniqueOrThrow({ where: { id: conversationId } });
  const collected = { ...((conversation.collected ?? {}) as Record<string, string>) };
  for (const entry of extracted) collected[entry.key] = entry.value;
  if (extracted.length) {
    await prisma.waConversation.update({ where: { id: conversationId }, data: { collected } });
  }
  if (!lead) return null;
  const questions = definition.qualification.questions;
  if (!questions.length) return { score: lead.score, status: lead.qualificationStatus ?? "unknown" };
  const result = computeQualification(questions, knownAnswers(lead.answers, collected), definition.qualification.qualifiedThreshold);
  const fromOtherSource = lead.qualificationStatus && !["unknown", "review"].includes(lead.qualificationStatus) && !hasSetterScore(lead.scoreDetails);
  if (!extracted.length || fromOtherSource) return { score: lead.score, status: lead.qualificationStatus ?? "unknown" };

  const previous = lead.qualificationStatus ?? "unknown";
  const nextStatus = result.status === "unknown" && previous !== "unknown" ? previous : result.status;
  const ctx = await setterSystemContext(lead.organizationId);
  await updateLead(ctx, lead.id, { score: result.score ?? undefined });
  await prisma.lead.update({
    where: { id: lead.id },
    data: { qualificationStatus: nextStatus, scoreDetails: result.details as unknown as Prisma.InputJsonValue },
  });
  if (nextStatus !== previous) {
    const label = nextStatus === "qualified" ? "qualifiziert" : nextStatus === "not_qualified" ? "nicht qualifiziert" : "offen";
    await setterTimeline(lead.organizationId, { leadId: lead.id }, `Setter-Qualifizierung: ${label}${result.score !== null ? ` (Score ${result.score})` : ""}`);
    if (nextStatus === "qualified") await advanceLeadStatus(ctx, lead.id, "qualified");
  }
  return { score: result.score, status: nextStatus };
}

function hasSetterScore(details: unknown): boolean {
  return Array.isArray(details) && details.some((entry) => entry && typeof entry === "object" && (entry as { source?: string }).source === "setter");
}

/** §7.9 Hot Lead: qualifiziert, kein künftiger Termin, kein Opt-out. */
async function updateHotLead(conversationId: string, definition: SetterDefinition, qualification: QualificationState, bookedNow: boolean): Promise<void> {
  const conversation = await prisma.waConversation.findUniqueOrThrow({ where: { id: conversationId } });
  const appointment = bookedNow || (await upcomingAppointment(conversation.organizationId, conversation.leadId));
  const hot = qualification?.status === "qualified" && !appointment && !conversation.optOutAt;
  if (!hot) {
    if (conversation.hotSince && appointment) await prisma.waConversation.update({ where: { id: conversationId }, data: { hotSince: null, hotReason: null } });
    return;
  }
  if (conversation.hotSince) return;
  const reason = `Qualifiziert${qualification?.score !== null && qualification?.score !== undefined ? ` (Score ${qualification.score})` : ""}, noch kein Termin`;
  await prisma.waConversation.update({ where: { id: conversationId }, data: { hotSince: new Date(), hotReason: reason } });
  const lead = conversation.leadId ? await prisma.lead.findUnique({ where: { id: conversation.leadId } }) : null;
  await setterTimeline(conversation.organizationId, { leadId: conversation.leadId, contactId: conversation.contactId }, `Hot Lead: ${reason}`);
  if (!definition.handoff.notifyHotLeads) return;
  const ctx = await setterSystemContext(conversation.organizationId);
  const recipients = await conversationRecipients(conversation.organizationId, {
    humanOwnerId: conversation.humanOwnerId,
    leadOwnerId: lead?.ownerId,
    staffUserId: definition.booking.staffUserId,
  });
  const name = lead?.firstName ?? lead?.lastName ?? conversation.phone;
  await notifyUsers(ctx, recipients, {
    type: "SETTER_HOT_LEAD",
    title: `Hot Lead: ${name}${lead?.companyName ? ` (${lead.companyName})` : ""}`,
    body: "Jetzt priorisiert nachfassen.",
    link: `/leads/setter?c=${conversationId}`,
    entityType: "Lead",
    entityId: lead?.id,
    dedupeKey: `hot:${conversationId}`,
  });
}

export type { GuardResult };
export { activePhases };
