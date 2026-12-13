import "server-only";
import { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/db";
import { emitDomainEvent } from "@/lib/events";
import { logError, logWarn } from "@/lib/logger";
import { cancelJobs, enqueue } from "@/server/jobs/queue";
import { computeFreeSlots, appointmentLabel, appointmentParts, slotListText, type Slot } from "@/lib/setter/slots";
import { renderTemplate } from "@/lib/setter/rules";
import { nextBusinessTime } from "@/lib/setter/time";
import { templateValues, type SetterDefinition } from "@/lib/setter/definition";
import { TEST_CALENDAR_NOTE } from "@/lib/setter/codes";
import { CalendarError } from "./calendar/types";
import { calendarFor } from "./calendar-access";
import { bookingConfirmationMessage } from "@/lib/setter/guards";
import { resolveSetter } from "./config";
import { setterSystemContext } from "./context";
import { conversationRecipients, notifyUsers } from "./notify";
import { hasWhatsappOptIn, isSuppressed, upcomingAppointment } from "./lead-state";
import { cancelFollowups, enqueueSend, handover, handoverText, queueAiMessage, setterTimeline } from "./engine";
import { adapterReady, resolveConnection } from "./whatsapp/adapter";

/**
 * Terminbuchung im Kalender (Leitfaden §7.11–§7.13): freie Slots, Buchung
 * nur aus angebotenen Slots mit erneuter Prüfung direkt davor, Bestätigung
 * erst nach Kalender-OK, Erinnerung, Absage und Umbuchung im Chat,
 * No-Show-Nachfassen.
 */

export function bookingEligible(definition: SetterDefinition, qualificationStatus: string | null): boolean {
  return definition.booking.enabled && (!definition.booking.requireQualified || qualificationStatus === "qualified");
}

function rulesOf(definition: SetterDefinition) {
  const booking = definition.booking;
  return {
    durationMinutes: booking.durationMinutes,
    bufferMinutes: booking.bufferMinutes,
    leadTimeHours: booking.leadTimeHours,
    businessHours: booking.businessHours,
    slotsToOffer: booking.slotsToOffer,
    horizonDays: booking.horizonDays,
  };
}

/** Freie Termine aus dem verbundenen Kalender — bei einem Kalenderfehler keine. */
export async function freeSlotsFor(organizationId: string, definition: SetterDefinition, options: { excludeStarts?: (Date | string)[] } = {}): Promise<Slot[]> {
  const booking = definition.booking;
  if (!booking.enabled || !booking.connectionId) return [];
  try {
    const { provider, ctx } = await calendarFor(organizationId, booking.connectionId);
    const now = new Date();
    const to = new Date(now.getTime() + (booking.horizonDays + 1) * 86_400_000);
    const busy = await provider.freeBusy(ctx, { from: now.toISOString(), to: to.toISOString() });
    return computeFreeSlots({ busy, now, rules: rulesOf(definition), timeZone: definition.timing.timezone, excludeStarts: options.excludeStarts });
  } catch (error) {
    logWarn("setter.free_slots_failed", { organizationId, error: (error as Error).message });
    return [];
  }
}

export type BookingResult = { kind: "booked"; meetingId: string } | { kind: "conflict"; alternatives: Slot[] } | { kind: "failed"; reason: string };

export async function bookSlot(input: { conversationId: string; slot: Slot; definition: SetterDefinition; company: string }): Promise<BookingResult> {
  const { definition, slot } = input;
  const booking = definition.booking;
  const conversation = await prisma.waConversation.findUniqueOrThrow({ where: { id: input.conversationId } });
  if (!booking.connectionId) return { kind: "failed", reason: "Buchung nicht möglich: kein Kalender verbunden" };
  const lead = conversation.leadId ? await prisma.lead.findUnique({ where: { id: conversation.leadId } }) : null;
  const timeZone = definition.timing.timezone;
  const start = new Date(slot.start);
  const end = new Date(slot.end);
  const buffer = booking.bufferMinutes * 60_000;
  const idempotencyKey = `setter-book:${conversation.id}:${slot.start}`;

  let calendar;
  try {
    calendar = await calendarFor(conversation.organizationId, booking.connectionId);
  } catch (error) {
    return { kind: "failed", reason: `Buchung nicht möglich: ${(error as Error).message}` };
  }

  const offerAlternatives = async (): Promise<BookingResult> => {
    const alternatives = await freeSlotsFor(conversation.organizationId, definition, { excludeStarts: [slot.start] });
    if (!alternatives.length) return { kind: "failed", reason: "Kein freier Termin mehr verfügbar" };
    const address = definition.identity.address;
    await queueAiMessage({
      conversationId: conversation.id,
      organizationId: conversation.organizationId,
      idempotencyKey: `conflict:${conversation.id}:${slot.start}:${Date.now()}`,
      text: `Dieser Termin ist leider gerade vergeben worden. Diese Alternativen sind frei:\n${slotListText(alternatives, address)}`,
      meta: { intent: "offer_slots", offeredSlots: alternatives },
    });
    await prisma.waConversation.update({ where: { id: conversation.id }, data: { offeredSlots: alternatives as unknown as Prisma.InputJsonValue } });
    return { kind: "conflict", alternatives };
  };

  // 1. Direkt vor der Buchung erneut prüfen
  try {
    const busy = await calendar.provider.freeBusy(calendar.ctx, {
      from: new Date(start.getTime() - buffer).toISOString(),
      to: new Date(end.getTime() + buffer).toISOString(),
    });
    const blocked = busy.some((entry) => new Date(entry.start).getTime() < end.getTime() + buffer && new Date(entry.end).getTime() > start.getTime() - buffer);
    if (blocked) return offerAlternatives();
  } catch (error) {
    return { kind: "failed", reason: `Buchung nicht möglich: ${(error as Error).message}` };
  }

  // 2. Anlegen — bei kurzer Störung einmal wiederholen (gefahrlos: ID folgt aus dem Schlüssel)
  const name = [lead?.firstName, lead?.lastName].filter(Boolean).join(" ") || "Lead";
  const eventInput = {
    start: start.toISOString(),
    end: end.toISOString(),
    timezone: timeZone,
    summary: `${input.company}: Termin mit ${lead?.firstName ?? name}${lead?.companyName ? ` (${lead.companyName})` : ""}`,
    description: "Vereinbart per WhatsApp über OKUN CRM.",
    attendeeEmail: booking.inviteLead && lead?.email && !lead.deletedAt ? lead.email : null,
    idempotencyKey,
  };
  let externalEventId: string;
  try {
    try {
      externalEventId = (await calendar.provider.createEvent(calendar.ctx, eventInput)).externalEventId;
    } catch (error) {
      if (!(error instanceof CalendarError) || !error.retryable) throw error;
      externalEventId = (await calendar.provider.createEvent(calendar.ctx, eventInput)).externalEventId;
    }
  } catch (error) {
    if (error instanceof CalendarError && (error.code === "slot_taken" || error.httpStatus === 409)) return offerAlternatives();
    logError("setter.booking_failed", error, { conversationId: conversation.id });
    return { kind: "failed", reason: `Buchung nicht möglich: ${(error as Error).message}` };
  }

  // 3. Erfolg erst jetzt festhalten — auch wenn sich das Gespräch inzwischen geändert hat
  const qualified = lead?.qualificationStatus === "qualified";
  const ownerId = lead?.ownerId ?? booking.staffUserId ?? null;
  const meeting = await prisma.meeting.upsert({
    where: { idempotencyKey },
    create: {
      organizationId: conversation.organizationId,
      title: eventInput.summary,
      description: eventInput.description,
      startAt: start,
      endAt: end,
      status: "SCHEDULED",
      ownerId,
      contactId: lead?.contactId ?? conversation.contactId,
      leadId: lead?.id ?? null,
      calendarConnectionId: booking.connectionId,
      calendarProvider: calendar.ctx.provider.toLowerCase(),
      externalEventId,
      timezone: timeZone,
      bookedBy: "setter",
      qualified,
      idempotencyKey,
      rescheduledFromId: conversation.rescheduleMeetingId,
    },
    update: { externalEventId },
  });
  const label = appointmentLabel(start, timeZone);
  const note = calendar.sandbox ? ` (${TEST_CALENDAR_NOTE})` : "";
  const ctx = await setterSystemContext(conversation.organizationId);
  if (lead) await prisma.lead.update({ where: { id: lead.id }, data: { nextMeetingAt: start } }).catch(() => undefined);
  await setterTimeline(conversation.organizationId, { leadId: conversation.leadId, contactId: conversation.contactId }, `Termin gebucht: ${label}${note}`);
  await emitDomainEvent(ctx, { name: "meeting.created", entityType: "MEETING", entityId: meeting.id, payload: { title: meeting.title, startAt: meeting.startAt.toISOString(), bookedBy: "setter", leadId: lead?.id ?? null } });
  await cancelFollowups(conversation.id, "booked");
  await prisma.waConversation.update({ where: { id: conversation.id }, data: { hotSince: null, hotReason: null, awaitingReplySince: null } });

  // Umbuchung: den alten Termin erst nach erfolgreicher neuer Buchung stornieren
  let rescheduledText: string | null = null;
  let rescheduleProblem = false;
  if (conversation.rescheduleMeetingId) {
    const old = await prisma.meeting.findUnique({ where: { id: conversation.rescheduleMeetingId } });
    if (old) {
      try {
        if (old.externalEventId && old.calendarConnectionId) {
          const oldCalendar = await calendarFor(old.organizationId, old.calendarConnectionId);
          await oldCalendar.provider.cancelEvent(oldCalendar.ctx, { externalEventId: old.externalEventId });
        }
        await prisma.meeting.update({ where: { id: old.id }, data: { status: "RESCHEDULED", cancelledAt: new Date() } });
        await cancelReminder(old.id);
        rescheduledText = appointmentLabel(old.startAt, timeZone);
      } catch (error) {
        rescheduleProblem = true;
        logWarn("setter.reschedule_cancel_failed", { meetingId: old.id, error: (error as Error).message });
      }
    }
  }

  const recipients = await conversationRecipients(conversation.organizationId, { humanOwnerId: conversation.humanOwnerId, leadOwnerId: lead?.ownerId, staffUserId: booking.staffUserId });
  await notifyUsers(ctx, recipients, {
    type: "SETTER_APPOINTMENT",
    title: rescheduledText ? "Termin über WhatsApp verschoben" : "Neuer Termin über WhatsApp gebucht",
    body: `${name}: ${label}${note}`,
    link: `/leads/setter?c=${conversation.id}`,
    entityType: "Lead",
    entityId: lead?.id,
    dedupeKey: `booked:${meeting.id}`,
  });

  await scheduleReminder(meeting.id, definition);

  const address = definition.identity.address;
  const slotText = `${slot.label.replace(/ Uhr$/, "")} Uhr`;
  const confirmation = rescheduledText
    ? `${address === "sie" ? "Ihr" : "Dein"} Termin wurde verschoben: ${slotText}. Der bisherige Termin am ${rescheduledText} ist abgesagt.`
    : rescheduleProblem
      ? `${address === "sie" ? "Ihr" : "Dein"} neuer Termin ist bestätigt: ${slotText}.`
      : bookingConfirmationMessage(address, slot.label);
  await queueAiMessage({
    conversationId: conversation.id,
    organizationId: conversation.organizationId,
    idempotencyKey: `booked:${meeting.id}`,
    text: confirmation,
    purpose: "booking_confirmation",
    kind: "booking",
    meta: { appointmentId: meeting.id, isSandboxCalendar: calendar.sandbox },
  });
  const phases = definition.phases.filter((phase) => phase.enabled).map((phase) => phase.key);
  const history = Array.isArray(conversation.phaseHistory) ? (conversation.phaseHistory as unknown[]) : [];
  await prisma.waConversation.update({
    where: { id: conversation.id },
    data: {
      offeredSlots: Prisma.DbNull,
      rescheduleMeetingId: null,
      ...(phases.includes("closing") && conversation.phase !== "closing"
        ? { phase: "closing", phaseHistory: [...history, { phase: "closing", at: new Date().toISOString() }] as Prisma.InputJsonValue }
        : {}),
    },
  });
  if (rescheduleProblem) {
    await handover(conversation.id, "Termin umgebucht, bisheriger Termin konnte nicht storniert werden – bitte prüfen");
  }
  return { kind: "booked", meetingId: meeting.id };
}

/* ── Erinnerung ────────────────────────────────────────────────────────── */

async function scheduleReminder(meetingId: string, definition: SetterDefinition): Promise<void> {
  const booking = definition.booking;
  if (!booking.reminderHoursBefore || !booking.reminderTemplateId) return;
  const meeting = await prisma.meeting.findUnique({ where: { id: meetingId } });
  if (!meeting) return;
  const runAt = new Date(meeting.startAt.getTime() - booking.reminderHoursBefore * 3_600_000);
  if (runAt <= new Date()) return;
  await enqueue("setter.reminder", { meetingId }, { runAt, singletonKey: `wa-reminder:${meetingId}`, organizationId: meeting.organizationId });
}

async function cancelReminder(meetingId: string): Promise<void> {
  await cancelJobs(`wa-reminder:${meetingId}`);
  await prisma.waMessage.updateMany({
    where: { status: "QUEUED", purpose: "reminder", meta: { path: ["appointmentId"], equals: meetingId } },
    data: { status: "CANCELLED", blockReason: "appointment_changed" },
  });
}

export async function reminderJob(payload: { meetingId: string }): Promise<string> {
  const meeting = await prisma.meeting.findUnique({ where: { id: payload.meetingId } });
  if (!meeting || meeting.status !== "SCHEDULED" || meeting.deletedAt || meeting.startAt <= new Date()) return "not_upcoming";
  const setter = await resolveSetter(meeting.organizationId);
  const templateId = setter?.definition.booking.reminderTemplateId;
  if (!setter?.active || !templateId) return "setter_inactive";
  const lead = meeting.leadId ? await prisma.lead.findUnique({ where: { id: meeting.leadId } }) : null;
  if (!lead || lead.contactStoppedAt) return "contact_stop";
  const conversation = await prisma.waConversation.findFirst({ where: { organizationId: meeting.organizationId, leadId: lead.id, status: "OPEN", optOutAt: null } });
  if (!conversation) return "no_conversation";
  const template = await prisma.waTemplate.findFirst({ where: { id: templateId, organizationId: meeting.organizationId } });
  if (!template || template.status !== "APPROVED") return "template_not_approved";
  const timeZone = setter.definition.timing.timezone;
  const rendered = renderTemplate(
    template.body,
    templateValues({
      firstName: lead.firstName,
      lastName: lead.lastName,
      offer: setter.definition.offer.name || null,
      company: setter.company,
      appointment: appointmentParts(meeting.startAt, timeZone),
    }),
    setter.definition.firstMessage.fallbacks,
  );
  try {
    const message = await prisma.waMessage.create({
      data: {
        organizationId: meeting.organizationId,
        conversationId: conversation.id,
        direction: "OUT",
        author: "ai",
        body: rendered.text,
        kind: "template",
        templateId: template.id,
        templateParams: rendered.params,
        purpose: "reminder",
        status: "QUEUED",
        scheduledFor: nextBusinessTime(new Date(), setter.definition.timing.businessHours, timeZone),
        idempotencyKey: `reminder:${meeting.id}`,
        meta: { appointmentId: meeting.id, setterVersionNo: setter.versionNo },
      },
    });
    await enqueueSend(message.id, message.scheduledFor ?? new Date(), meeting.organizationId);
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")) throw error;
  }
  return "queued";
}

/* ── §7.12 Absage und Umbuchung im Chat ───────────────────────────────── */

export async function handleAppointmentChange(input: { conversationId: string; appointmentId: string; change: "cancel" | "reschedule"; basedOnInboundId: string }): Promise<void> {
  const conversation = await prisma.waConversation.findUniqueOrThrow({ where: { id: input.conversationId } });
  const meeting = await prisma.meeting.findUniqueOrThrow({ where: { id: input.appointmentId } });
  const setter = await resolveSetter(conversation.organizationId);
  if (!setter) return;
  const definition = setter.definition;
  const address = definition.identity.address;
  const timeZone = definition.timing.timezone;
  const label = appointmentLabel(meeting.startAt, timeZone);
  const lead = conversation.leadId ? await prisma.lead.findUnique({ where: { id: conversation.leadId } }) : null;
  const eligible = bookingEligible(definition, lead?.qualificationStatus ?? null);
  const your = address === "sie" ? "Ihr" : "dein";

  if (input.change === "cancel") {
    try {
      if (meeting.externalEventId && meeting.calendarConnectionId) {
        const calendar = await calendarFor(meeting.organizationId, meeting.calendarConnectionId);
        await calendar.provider.cancelEvent(calendar.ctx, { externalEventId: meeting.externalEventId });
      }
    } catch (error) {
      await handover(conversation.id, `Absagewunsch zum Termin am ${label} – ${(error as Error).message}. Bitte manuell absagen.`, {
        message: handoverText(address),
        basedOnInboundAt: input.basedOnInboundId,
      });
      return;
    }
    await prisma.meeting.update({ where: { id: meeting.id }, data: { status: "CANCELLED", cancelledAt: new Date() } });
    await cancelReminder(meeting.id);
    const ctx = await setterSystemContext(conversation.organizationId);
    await setterTimeline(conversation.organizationId, { leadId: conversation.leadId, contactId: conversation.contactId }, `Termin per WhatsApp abgesagt: ${label}`);
    const recipients = await conversationRecipients(conversation.organizationId, { humanOwnerId: conversation.humanOwnerId, leadOwnerId: lead?.ownerId, staffUserId: definition.booking.staffUserId });
    await notifyUsers(ctx, recipients, { type: "SETTER_APPOINTMENT", title: "Termin per WhatsApp abgesagt", body: label, link: `/leads/setter?c=${conversation.id}`, dedupeKey: `cancelled:${meeting.id}` });
    const slots = eligible ? await freeSlotsFor(conversation.organizationId, definition, { excludeStarts: [meeting.startAt] }) : [];
    const text = slots.length
      ? `Alles klar – ${your} Termin am ${label} ist abgesagt. Falls ${address === "sie" ? "Sie" : "du"} einen neuen Termin ${address === "sie" ? "möchten" : "möchtest"}, diese Zeiten sind frei:\n${slotListText(slots, address)}`
      : `Alles klar – ${your} Termin am ${label} ist abgesagt. ${address === "sie" ? "Melden Sie sich gern, wenn Sie" : "Melde dich gern, wenn du"} einen neuen Termin ${address === "sie" ? "möchten" : "möchtest"}.`;
    await queueAiMessage({
      conversationId: conversation.id,
      organizationId: conversation.organizationId,
      idempotencyKey: `cancel:${meeting.id}`,
      text,
      meta: { intent: "appointment_cancelled", appointmentId: meeting.id, offeredSlots: slots },
    });
    await prisma.waConversation.update({ where: { id: conversation.id }, data: { offeredSlots: slots.length ? (slots as unknown as Prisma.InputJsonValue) : Prisma.DbNull } });
    return;
  }

  // Umbuchung: Alternativen ohne den bisherigen Termin; der bleibt bis zur neuen Wahl bestehen.
  const slots = definition.booking.enabled ? await freeSlotsFor(conversation.organizationId, definition, { excludeStarts: [meeting.startAt] }) : [];
  if (!slots.length) {
    await handover(conversation.id, `Umbuchungswunsch zum Termin am ${label} – keine freien Alternativen`, { message: handoverText(address), basedOnInboundAt: input.basedOnInboundId });
    return;
  }
  await prisma.waConversation.update({
    where: { id: conversation.id },
    data: { rescheduleMeetingId: meeting.id, offeredSlots: slots as unknown as Prisma.InputJsonValue },
  });
  await queueAiMessage({
    conversationId: conversation.id,
    organizationId: conversation.organizationId,
    idempotencyKey: `reschedule:${meeting.id}:${input.basedOnInboundId}`,
    text: `Gern verschieben wir ${your === "dein" ? "deinen" : "Ihren"} Termin am ${label}. Diese Zeiten sind frei:\n${slotListText(slots, address)}\n${address === "sie" ? "Ihr" : "Dein"} bisheriger Termin bleibt bestehen, bis ${address === "sie" ? "Sie einen neuen auswählen" : "du einen neuen auswählst"}.`,
    meta: { intent: "reschedule", appointmentId: meeting.id, offeredSlots: slots },
  });
}

/* ── §7.13 No-Show-Nachfassen ─────────────────────────────────────────── */

/** Wird aufgerufen, wenn ein Mensch einen Setter-Termin als „nicht erschienen“ markiert. */
export async function onMeetingNoShow(meetingId: string): Promise<void> {
  const meeting = await prisma.meeting.findUnique({ where: { id: meetingId }, select: { id: true, organizationId: true, leadId: true } });
  if (!meeting?.leadId) return;
  const setter = await resolveSetter(meeting.organizationId);
  if (!setter?.active || !setter.definition.noShow.enabled) return;
  await enqueue("setter.noShow", { meetingId }, {
    runAt: new Date(Date.now() + setter.definition.noShow.delayHours * 3_600_000),
    singletonKey: `wa-noshow:${meetingId}`,
    organizationId: meeting.organizationId,
  });
}

export async function noShowJob(payload: { meetingId: string }): Promise<string> {
  const meeting = await prisma.meeting.findUnique({ where: { id: payload.meetingId } });
  if (!meeting?.leadId) return "no_lead";
  const setter = await resolveSetter(meeting.organizationId);
  if (!setter?.active || !setter.definition.noShow.enabled) return "setter_inactive";
  const lead = await prisma.lead.findUnique({ where: { id: meeting.leadId } });
  if (!lead || lead.isTest) return "test_lead";
  if (lead.contactStoppedAt) return "contact_stop";
  if (!(await hasWhatsappOptIn(lead))) return "no_opt_in";
  if (await upcomingAppointment(meeting.organizationId, lead.id)) return "appointment_upcoming";
  const templateId = setter.definition.noShow.templateId;
  const template = templateId ? await prisma.waTemplate.findFirst({ where: { id: templateId, organizationId: meeting.organizationId } }) : null;
  if (!template || template.status !== "APPROVED") return "template_not_approved";
  const connection = await resolveConnection(meeting.organizationId);
  if (!connection || !adapterReady(connection)) return "no_connection";
  const conversation = await prisma.waConversation.findFirst({ where: { organizationId: meeting.organizationId, leadId: lead.id, status: "OPEN" } });
  if (!conversation || conversation.optOutAt || conversation.aiState !== "ACTIVE") return "conversation_unavailable";
  if (await isSuppressed(meeting.organizationId, conversation.phone)) return "suppressed";
  const timing = setter.definition.timing;
  const rendered = renderTemplate(
    template.body,
    templateValues({
      firstName: lead.firstName,
      lastName: lead.lastName,
      offer: setter.definition.offer.name || null,
      company: setter.company,
      appointment: appointmentParts(meeting.startAt, timing.timezone),
    }),
    setter.definition.firstMessage.fallbacks,
  );
  const scheduledFor = nextBusinessTime(new Date(), timing.businessHours, timing.timezone);
  try {
    const message = await prisma.waMessage.create({
      data: {
        organizationId: meeting.organizationId,
        conversationId: conversation.id,
        direction: "OUT",
        author: "ai",
        body: rendered.text,
        kind: "template",
        templateId: template.id,
        templateParams: rendered.params,
        purpose: "no_show_followup",
        status: "QUEUED",
        scheduledFor,
        idempotencyKey: `noshow:${meeting.id}`,
        meta: { appointmentId: meeting.id, setterVersionNo: setter.versionNo },
      },
    });
    const phases = setter.definition.phases.filter((phase) => phase.enabled).map((phase) => phase.key);
    await prisma.waConversation.update({
      where: { id: conversation.id },
      data: { offeredSlots: Prisma.DbNull, ...(phases.includes("appointment") ? { phase: "appointment" } : {}) },
    });
    await enqueueSend(message.id, scheduledFor, meeting.organizationId);
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")) throw error;
    return "duplicate";
  }
  return "queued";
}
