import "server-only";
import { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/db";
import type { ActorContext } from "@/lib/context";
import { logInfo, logWarn } from "@/lib/logger";
import { logSystemActivity } from "@/server/services/activities";
import { createNote } from "@/server/services/notes";
import { cancelJobs, enqueue } from "@/server/jobs/queue";
import { renderTemplate } from "@/lib/setter/rules";
import { activePhases, templateValues, type SetterDefinition } from "@/lib/setter/definition";
import {
  formatShort,
  isQuietHours,
  isServiceWindowOpen,
  isWithinBusinessHours,
  nextBusinessTime,
  nextDayBusinessStart,
  nextOutsideQuietHours,
  startOfLocalDay,
} from "@/lib/setter/time";
import {
  BLOCK_REASONS,
  COMPANY_INITIATED,
  CONTACT_ATTEMPTS,
  TEST_MODE_NOTE,
  blockReasonLabel,
  type BlockReason,
} from "@/lib/setter/codes";
import { appointmentLabel } from "@/lib/setter/slots";
import { resolveSetter, globalStopActive, type ResolvedSetter } from "./config";
import { setterSystemContext } from "./context";
import { conversationRecipients, notifyUsers } from "./notify";
import {
  advanceLeadStatus,
  applyContactStop,
  hasWhatsappOptIn,
  isSuppressed,
  leadPhone,
  leadSource,
  upcomingAppointment,
} from "./lead-state";
import { adapterFor, adapterReady, resolveConnection, type WaConnectionRecord } from "./whatsapp/adapter";

/**
 * Kern des WhatsApp-Setters: Start nach Lead-Eingang (§7.1), Prüfung vor
 * jedem Versand (§7.2), Versand mit Fehlerbehandlung (§7.3), Follow-ups
 * (§7.4), Opt-out (§7.5.6), Übergabe an einen Menschen (§7.10).
 *
 * Sperrreihenfolge: immer erst das Gespräch, dann die Nachricht
 * (SELECT … FOR UPDATE). Externe Aufrufe laufen außerhalb von Transaktionen.
 */

type Tx = Prisma.TransactionClient;
const AWAIT_REPLY_PURPOSES = ["first_message", "reply", "followup", "no_show_followup", "reactivation"];
const SEND_JOB = "setter.send";

export async function lockConversation(tx: Tx, conversationId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM "WaConversation" WHERE id = ${conversationId} FOR UPDATE`;
}

async function lockMessage(tx: Tx, messageId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM "WaMessage" WHERE id = ${messageId} FOR UPDATE`;
}

export function openKeyFor(organizationId: string, phone: string): string {
  return `${organizationId}:${phone}`;
}

async function timeline(organizationId: string, links: { leadId?: string | null; contactId?: string | null }, subject: string, body?: string, metadata?: Record<string, unknown>) {
  if (!links.leadId && !links.contactId) return;
  const ctx = await setterSystemContext(organizationId);
  await logSystemActivity(ctx, {
    subject,
    body,
    links: { leadId: links.leadId ?? undefined, contactId: links.leadId ? undefined : (links.contactId ?? undefined) },
    metadata: { setter: true, ...metadata },
  });
}

export async function enqueueSend(messageId: string, runAt: Date, organizationId: string, priority = 0, suffix?: string): Promise<void> {
  await enqueue(SEND_JOB, { messageId }, {
    runAt,
    singletonKey: suffix ? `wa-send:${messageId}:${suffix}` : `wa-send:${messageId}`,
    maxAttempts: 6,
    priority,
    organizationId,
  });
}

/** Eine KI-Nachricht (freier Text) einstellen und den Versand planen. Doppelte (Schlüssel) entfallen. */
export async function queueAiMessage(input: {
  conversationId: string;
  organizationId: string;
  idempotencyKey: string;
  text: string;
  meta: Record<string, unknown>;
  purpose?: string;
  kind?: string;
}): Promise<string | null> {
  try {
    const message = await prisma.waMessage.create({
      data: {
        organizationId: input.organizationId,
        conversationId: input.conversationId,
        direction: "OUT",
        author: "ai",
        body: input.text,
        kind: input.kind ?? "text",
        purpose: input.purpose ?? "reply",
        status: "QUEUED",
        scheduledFor: new Date(),
        idempotencyKey: input.idempotencyKey,
        meta: input.meta as Prisma.InputJsonValue,
      },
    });
    await enqueueSend(message.id, new Date(), input.organizationId, 5);
    return message.id;
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") return null;
    throw error;
  }
}

/* ── Auslöser ──────────────────────────────────────────────────────────── */

/** Bei jedem neuen Lead: den Start einplanen, wenn der Setter läuft. */
export async function onLeadCreated(organizationId: string, leadId: string): Promise<void> {
  const config = await prisma.setterConfig.findUnique({ where: { organizationId }, select: { status: true } });
  if (config?.status !== "ACTIVE") return;
  // Kurz warten: Formular-Importe legen Einwilligung und Antworten direkt nach dem Lead ab.
  await enqueue("setter.leadReceived", { leadId }, { singletonKey: `wa-lead:${leadId}`, organizationId, maxAttempts: 3, runAt: new Date(Date.now() + 5_000) });
}

/** Offenes Gespräch je Rufnummer finden oder anlegen (§7.1 Schritt 6). */
export async function ensureConversation(input: {
  lead: { id: string; organizationId: string; contactId: string | null; source: string | null };
  phone: string;
  connectionId: string;
  setterVersionNo: number | null;
  definition: SetterDefinition;
}) {
  const { lead, phone, definition } = input;
  const openKey = openKeyFor(lead.organizationId, phone);
  const existing = await prisma.waConversation.findUnique({ where: { openKey } });
  if (existing) return existing;
  const firstPhase = activePhases(definition)[0];
  try {
    return await prisma.waConversation.create({
      data: {
        organizationId: lead.organizationId,
        leadId: lead.id,
        contactId: lead.contactId,
        phone,
        openKey,
        connectionId: input.connectionId,
        setterVersionNo: input.setterVersionNo,
        aiState: "ACTIVE",
        phase: firstPhase?.key ?? null,
        phaseHistory: firstPhase ? [{ phase: firstPhase.key, at: new Date().toISOString() }] : [],
        source: leadSource(lead.source),
      },
    });
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")) throw error;
    return prisma.waConversation.findUniqueOrThrow({ where: { openKey } });
  }
}

/* ── §7.1 Start nach Lead-Eingang ──────────────────────────────────────── */

export type StartOutcome = { started: true; messageId: string; scheduledFor: string } | { started: false; reason: BlockReason | "already_started" | "linked" | "silent" };

export async function leadReceivedJob(payload: { leadId: string }): Promise<StartOutcome> {
  const lead = await prisma.lead.findUnique({ where: { id: payload.leadId } });
  if (!lead || lead.deletedAt) return { started: false, reason: "silent" };
  const setter = await resolveSetter(lead.organizationId);
  if (!setter) return { started: false, reason: "silent" };
  const links = { leadId: lead.id, contactId: lead.contactId };
  const stop = async (reason: BlockReason): Promise<StartOutcome> => {
    await timeline(lead.organizationId, links, `WhatsApp-Setter nicht gestartet: ${BLOCK_REASONS[reason]}`, undefined, { blockReason: reason });
    return { started: false, reason };
  };

  if (lead.isTest) return stop("test_lead");
  if (lead.duplicateOfLeadId) return stop("duplicate");
  if (lead.contactStoppedAt) return stop("contact_stop");
  if (!(await hasWhatsappOptIn(lead))) return stop("no_opt_in");
  const phone = await leadPhone(lead);
  if (!phone) return stop("no_phone");
  if (await isSuppressed(lead.organizationId, phone)) return stop("suppressed");

  if (!setter.active) return stop("setter_inactive");
  const definition = setter.definition;
  if (!definition.triggers.sources.includes(leadSource(lead.source))) return stop("source_disabled");

  const connection = await resolveConnection(lead.organizationId);
  if (!connection) return stop("no_connection");
  if (!adapterReady(connection)) return stop("connection_not_live_ready");
  const templateId = definition.firstMessage.templateId;
  if (!templateId) return stop("template_missing");
  const template = await prisma.waTemplate.findFirst({ where: { id: templateId, organizationId: lead.organizationId } });
  if (!template) return stop("template_missing");
  if (template.status !== "APPROVED") return stop("template_not_approved");

  // §7.1 Schritt 6: offenes Gespräch je Rufnummer.
  const conversation = await ensureConversation({ lead, phone, connectionId: connection.id, setterVersionNo: setter.versionNo, definition });
  if (conversation.optOutAt || conversation.aiState === "STOPPED") return stop("opted_out");
  const recentOutbound = await prisma.waMessage.findFirst({
    where: {
      conversationId: conversation.id,
      direction: "OUT",
      status: { in: ["SENDING", "SENT", "DELIVERED", "READ"] },
      sentAt: { gte: new Date(Date.now() - 7 * 86_400_000) },
    },
    select: { id: true },
  });
  if (recentOutbound && conversation.leadId !== lead.id) {
    await prisma.waConversation.update({ where: { id: conversation.id }, data: { leadId: lead.id } });
    await timeline(lead.organizationId, links, "WhatsApp: bestehendes Gespräch wird fortgeführt – keine erneute Erstnachricht");
    return { started: false, reason: "linked" };
  }

  const offer = definition.offer.name || null;
  const rendered = renderTemplate(
    template.body,
    templateValues({ firstName: lead.firstName, lastName: lead.lastName, offer, company: setter.company }),
    definition.firstMessage.fallbacks,
  );
  const base = new Date(Date.now() + (definition.timing.mode === "delay" ? definition.timing.delayMinutes * 60_000 : 0));
  const scheduledFor = definition.timing.firstMessageAnyTime
    ? nextOutsideQuietHours(base, definition.timing.timezone)
    : nextBusinessTime(base, definition.timing.businessHours, definition.timing.timezone);

  let messageId: string;
  try {
    const message = await prisma.waMessage.create({
      data: {
        organizationId: lead.organizationId,
        conversationId: conversation.id,
        direction: "OUT",
        author: "ai",
        body: rendered.text,
        templateId: template.id,
        templateParams: rendered.params,
        kind: "template",
        purpose: "first_message",
        status: "QUEUED",
        scheduledFor,
        idempotencyKey: `first:${lead.id}`,
        meta: { setterVersionNo: setter.versionNo, missingVariables: rendered.missing, isSandbox: connection.mode === "SANDBOX" },
      },
    });
    messageId = message.id;
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") return { started: false, reason: "already_started" };
    throw error;
  }
  await prisma.waConversation.update({
    where: { id: conversation.id },
    data: { leadId: lead.id, connectionId: connection.id, setterVersionNo: setter.versionNo },
  });
  await enqueueSend(messageId, scheduledFor, lead.organizationId);
  const note = connection.mode === "SANDBOX" ? ` (${TEST_MODE_NOTE})` : "";
  await timeline(lead.organizationId, links, `WhatsApp-Erstnachricht geplant (${formatShort(scheduledFor, definition.timing.timezone)})${note}`);
  return { started: true, messageId, scheduledFor: scheduledFor.toISOString() };
}

/* ── §7.2 Prüfung vor jedem Versand ────────────────────────────────────── */

type Decision =
  | { action: "send" }
  | { action: "block"; reason: BlockReason }
  | { action: "cancel"; reason: BlockReason }
  | { action: "defer"; until: Date; reason?: BlockReason };

type SendContext = {
  message: Prisma.WaMessageGetPayload<object>;
  conversation: Prisma.WaConversationGetPayload<object>;
  setter: ResolvedSetter | null;
  connection: WaConnectionRecord | null;
  now: Date;
};

export async function checkBeforeSend(tx: Tx, input: SendContext): Promise<Decision> {
  const { message, conversation, setter, connection, now } = input;
  const isAi = message.author === "ai";
  const companyInitiated = (COMPANY_INITIATED as readonly string[]).includes(message.purpose);
  const meta = (message.meta ?? {}) as Record<string, unknown>;

  if (await globalStopActive()) return { action: "cancel", reason: "global_stop" };
  if (conversation.status === "CLOSED") return { action: "cancel", reason: "conversation_closed" };
  if (conversation.optOutAt || conversation.aiState === "STOPPED") return { action: "block", reason: "opted_out" };
  if (isAi && conversation.aiState === "PAUSED" && message.purpose !== "handover") return { action: "cancel", reason: "ai_paused" };

  const lead = conversation.leadId ? await tx.lead.findUnique({ where: { id: conversation.leadId } }) : null;
  if (lead?.contactStoppedAt) return { action: "block", reason: "contact_stop" };
  if (lead?.isTest) return { action: "block", reason: "test_lead" };
  if (!conversation.phone) return { action: "block", reason: "no_phone" };
  const suppressed = await tx.suppressionEntry.findUnique({
    where: { organizationId_scope_value: { organizationId: conversation.organizationId, scope: "PHONE", value: conversation.phone } },
    select: { id: true },
  });
  if (suppressed) return { action: "block", reason: "suppressed" };
  if (isAi && !setter?.active) return { action: "cancel", reason: "setter_inactive" };

  if (message.kind === "template") {
    const optIn = lead ? await hasWhatsappOptIn(lead) : await contactOptIn(tx, conversation.contactId);
    if (!optIn) return { action: "block", reason: "no_opt_in" };
  }
  if (!connection) return { action: "block", reason: "no_connection" };
  if (!adapterReady(connection)) return { action: "block", reason: "connection_not_live_ready" };

  if (message.kind === "template") {
    const template = message.templateId ? await tx.waTemplate.findUnique({ where: { id: message.templateId } }) : null;
    if (!template) return { action: "block", reason: "template_missing" };
    if (template.status !== "APPROVED") return { action: "block", reason: "template_not_approved" };
  } else if (!isServiceWindowOpen(conversation.lastInboundAt, now)) {
    return { action: "block", reason: "window_closed" };
  }

  if (message.purpose === "followup") {
    const since = conversation.awaitingReplySince?.toISOString() ?? null;
    if (!since || since !== meta.awaitingSince) return { action: "cancel", reason: "replied" };
  }
  if ((message.purpose === "followup" || message.purpose === "reactivation") && (await upcomingAppointment(conversation.organizationId, conversation.leadId, now))) {
    return { action: "cancel", reason: "booked" };
  }
  // Erinnerung nur, solange der Termin wirklich noch bevorsteht (Leitfaden §15).
  if (message.purpose === "reminder" && typeof meta.appointmentId === "string") {
    const meeting = await tx.meeting.findUnique({ where: { id: meta.appointmentId }, select: { status: true, startAt: true, deletedAt: true } });
    if (!meeting || meeting.status !== "SCHEDULED" || meeting.deletedAt || meeting.startAt <= now) return { action: "cancel", reason: "appointment_not_upcoming" };
  }
  if (message.purpose === "reply" && typeof meta.basedOnInboundAt === "string" && conversation.lastInboundAt) {
    if (conversation.lastInboundAt.getTime() > new Date(meta.basedOnInboundAt).getTime()) return { action: "cancel", reason: "stale" };
  }

  if (isAi && companyInitiated && setter) {
    const timing = setter.definition.timing;
    if (message.purpose === "first_message" && timing.firstMessageAnyTime) {
      if (isQuietHours(now, timing.timezone)) return { action: "defer", until: nextOutsideQuietHours(now, timing.timezone), reason: "quiet_hours" };
    } else if (!isWithinBusinessHours(now, timing.businessHours, timing.timezone)) {
      return { action: "defer", until: nextBusinessTime(now, timing.businessHours, timing.timezone) };
    }
    if (message.purpose === "no_show_followup" && (await upcomingAppointment(conversation.organizationId, conversation.leadId, now))) {
      return { action: "cancel", reason: "appointment_upcoming" };
    }
    if ((CONTACT_ATTEMPTS as readonly string[]).includes(message.purpose)) {
      const dayStart = startOfLocalDay(now, timing.timezone);
      const sentToday = await tx.waMessage.count({
        where: {
          organizationId: conversation.organizationId,
          isSimulation: false,
          purpose: { in: [...CONTACT_ATTEMPTS] },
          OR: [{ status: "SENDING" }, { status: { in: ["SENT", "DELIVERED", "READ"] }, sentAt: { gte: dayStart } }],
        },
      });
      if (sentToday >= timing.dailyLimit) return { action: "defer", until: nextDayBusinessStart(now, timing.businessHours, timing.timezone) };
    }
  }
  return { action: "send" };
}

async function contactOptIn(tx: Tx, contactId: string | null): Promise<boolean> {
  if (!contactId) return false;
  const consent = await tx.contactConsent.findUnique({ where: { contactId_channel: { contactId, channel: "whatsapp" } }, select: { status: true } });
  return consent?.status === "granted";
}

/* ── §7.3 Versand ──────────────────────────────────────────────────────── */

const UNCLEAR = "Zustellstatus ungeklärt – keine automatische Wiederholung, um Doppelversand zu vermeiden. Bitte Chat prüfen.";

export async function sendJob(payload: { messageId: string }, job: { attempts: number; maxAttempts: number } = { attempts: 1, maxAttempts: 6 }): Promise<string> {
  const now = new Date();
  const first = await prisma.waMessage.findUnique({ where: { id: payload.messageId }, select: { conversationId: true, isSimulation: true, organizationId: true } });
  if (!first || first.isSimulation) return "skipped";
  const setter = await resolveSetter(first.organizationId);
  const connection = await resolveConnection(first.organizationId);

  type Prepared = { kind: "send"; message: SendContext["message"]; conversation: SendContext["conversation"] } | { kind: "done"; result: string; deferUntil?: Date };
  const prepared: Prepared = await prisma.$transaction(async (tx) => {
    await lockConversation(tx, first.conversationId);
    await lockMessage(tx, payload.messageId);
    const message = await tx.waMessage.findUniqueOrThrow({ where: { id: payload.messageId } });
    if (message.status !== "QUEUED") return { kind: "done", result: "not_queued" };
    const conversation = await tx.waConversation.findUniqueOrThrow({ where: { id: message.conversationId } });
    const decision = await checkBeforeSend(tx, { message, conversation, setter, connection, now });
    if (decision.action === "send") {
      await tx.waMessage.update({ where: { id: message.id }, data: { status: "SENDING", error: null } });
      return { kind: "send", message, conversation };
    }
    if (decision.action === "defer") {
      await tx.waMessage.update({ where: { id: message.id }, data: { scheduledFor: decision.until } });
      return { kind: "done", result: "deferred", deferUntil: decision.until };
    }
    await tx.waMessage.update({
      where: { id: message.id },
      data: { status: decision.action === "block" ? "BLOCKED" : "CANCELLED", blockReason: decision.reason },
    });
    return { kind: "done", result: `${decision.action}:${decision.reason}` };
  });

  if (prepared.kind === "done") {
    if (prepared.deferUntil) await enqueueSend(payload.messageId, prepared.deferUntil, first.organizationId, 0, String(prepared.deferUntil.getTime()));
    if (prepared.result.startsWith("block:")) await reportNotSent(payload.messageId);
    return prepared.result;
  }

  const { message, conversation } = prepared;
  const adapter = adapterFor(connection!);
  const callbackData = message.idempotencyKey ?? message.id;
  let outcome;
  if (message.kind === "template") {
    const template = await prisma.waTemplate.findUniqueOrThrow({ where: { id: message.templateId! } });
    outcome = await adapter.sendTemplate({ to: conversation.phone, name: template.name, language: template.language, params: message.templateParams, callbackData });
  } else {
    outcome = await adapter.sendText({ to: conversation.phone, body: message.body, callbackData });
  }

  if (outcome.ok) {
    await recordSent(message.id, outcome.externalMessageId, setter);
    return "sent";
  }
  if (outcome.kind === "retry") {
    if (job.attempts >= job.maxAttempts) {
      await prisma.waMessage.update({ where: { id: message.id }, data: { status: "FAILED", error: `Senden mehrfach fehlgeschlagen: ${outcome.message}` } });
      await reportNotSent(message.id);
      return "failed";
    }
    await prisma.waMessage.update({ where: { id: message.id }, data: { status: "QUEUED", error: outcome.message } });
    throw new Error(`Versand später erneut: ${outcome.message}`);
  }
  await prisma.waMessage.update({
    where: { id: message.id },
    data: { status: "FAILED", error: outcome.kind === "unclear" ? UNCLEAR : outcome.message },
  });
  await reportNotSent(message.id);
  return "failed";
}

async function recordSent(messageId: string, externalMessageId: string, setter: ResolvedSetter | null): Promise<void> {
  const now = new Date();
  const result = await prisma.$transaction(async (tx) => {
    const current = await tx.waMessage.findUniqueOrThrow({ where: { id: messageId }, select: { conversationId: true } });
    await lockConversation(tx, current.conversationId);
    await lockMessage(tx, messageId);
    const message = await tx.waMessage.update({
      where: { id: messageId },
      data: { status: "SENT", externalMessageId, sentAt: now, error: null },
    });
    const conversation = await tx.waConversation.findUniqueOrThrow({ where: { id: message.conversationId } });
    const startsWaiting = !conversation.awaitingReplySince && AWAIT_REPLY_PURPOSES.includes(message.purpose);
    const updated = await tx.waConversation.update({
      where: { id: conversation.id },
      data: {
        lastMessageAt: now,
        lastOutboundAt: now,
        lastMessagePreview: message.body.slice(0, 160),
        ...(startsWaiting ? { awaitingReplySince: now, followupStep: 0 } : {}),
      },
    });
    return { message, conversation: updated, startsWaiting };
  });

  const { message, conversation } = result;
  if (conversation.leadId) await prisma.lead.update({ where: { id: conversation.leadId }, data: { lastOutboundAt: now } }).catch(() => undefined);
  if (result.startsWaiting && (message.purpose === "first_message" || message.purpose === "reply") && conversation.aiState === "ACTIVE" && setter) {
    await scheduleFollowup(conversation.id, conversation.awaitingReplySince!, 0, setter.definition);
  }
  const meta = (message.meta ?? {}) as Record<string, unknown>;
  const note = meta.isSandbox ? ` (${TEST_MODE_NOTE})` : "";
  const links = { leadId: conversation.leadId, contactId: conversation.contactId };
  if (message.purpose === "first_message") {
    await timeline(message.organizationId, links, `WhatsApp-Erstnachricht gesendet${note}`, message.body);
    if (conversation.leadId) await advanceLeadStatus(await setterSystemContext(message.organizationId), conversation.leadId, "attempted");
  } else if (message.purpose === "no_show_followup") {
    await timeline(message.organizationId, links, `WhatsApp: No-Show-Nachfassen gesendet${note}`, message.body);
  } else if (message.purpose === "reactivation") {
    await timeline(message.organizationId, links, `WhatsApp: Reaktivierung gesendet${note}`, message.body);
  }
}

/** Nicht gesendete unternehmensinitiierte oder manuelle Nachrichten landen in der Zeitleiste. */
async function reportNotSent(messageId: string): Promise<void> {
  const message = await prisma.waMessage.findUnique({ where: { id: messageId }, include: { conversation: true } });
  if (!message) return;
  const relevant = message.author === "user" || (COMPANY_INITIATED as readonly string[]).includes(message.purpose);
  if (!relevant) return;
  const reason = message.blockReason ? blockReasonLabel(message.blockReason) : (message.error ?? "unbekannter Grund");
  await timeline(message.organizationId, { leadId: message.conversation.leadId, contactId: message.conversation.contactId }, `WhatsApp-Nachricht nicht gesendet: ${reason}`);
}

/** Wartung alle 5 Minuten: hängende Sendungen nie automatisch nachsenden. */
export async function maintenanceJob(now = new Date()): Promise<number> {
  const stuck = await prisma.waMessage.updateMany({
    where: { status: "SENDING", updatedAt: { lt: new Date(now.getTime() - 15 * 60_000) } },
    data: { status: "FAILED", error: "Zustellstatus ungeklärt (Versand unterbrochen) – keine automatische Wiederholung" },
  });
  if (stuck.count) logWarn("setter.stuck_messages_failed", { count: stuck.count });
  return stuck.count;
}

/* ── §7.4 Follow-ups ───────────────────────────────────────────────────── */

export async function scheduleFollowup(conversationId: string, since: Date, step: number, definition: SetterDefinition): Promise<void> {
  const followup = definition.followups[step];
  if (!followup) return;
  const conversation = await prisma.waConversation.findUnique({ where: { id: conversationId }, select: { organizationId: true } });
  await enqueue("setter.followup", { conversationId, since: since.toISOString(), step }, {
    runAt: new Date(since.getTime() + followup.afterHours * 3_600_000),
    singletonKey: `wa-followup:${conversationId}:${since.getTime()}:${step}`,
    organizationId: conversation?.organizationId ?? null,
  });
}

export async function followupJob(payload: { conversationId: string; since: string; step: number }): Promise<string> {
  const conversation = await prisma.waConversation.findUnique({ where: { id: payload.conversationId } });
  if (!conversation) return "gone";
  if (conversation.awaitingReplySince?.toISOString() !== payload.since) return "replied";
  if (conversation.followupStep !== payload.step) return "step_mismatch";
  if (conversation.aiState !== "ACTIVE" || conversation.optOutAt || conversation.status !== "OPEN") return "inactive";
  const setter = await resolveSetter(conversation.organizationId);
  if (!setter?.active) return "setter_inactive";
  if (await upcomingAppointment(conversation.organizationId, conversation.leadId)) return "booked";
  const followup = setter.definition.followups[payload.step];
  if (!followup) return "no_step";

  const lead = conversation.leadId ? await prisma.lead.findUnique({ where: { id: conversation.leadId } }) : null;
  const values = templateValues({ firstName: lead?.firstName, lastName: lead?.lastName, offer: setter.definition.offer.name || null, company: setter.company });
  const timing = setter.definition.timing;
  const scheduledFor = nextBusinessTime(new Date(), timing.businessHours, timing.timezone);
  const windowOpen = isServiceWindowOpen(conversation.lastInboundAt, scheduledFor);
  const base = {
    organizationId: conversation.organizationId,
    conversationId: conversation.id,
    direction: "OUT" as const,
    author: "ai",
    purpose: "followup",
    scheduledFor,
    idempotencyKey: `fu:${conversation.id}:${new Date(payload.since).getTime()}:${payload.step}`,
    meta: { awaitingSince: payload.since, step: payload.step, setterVersionNo: setter.versionNo },
  };
  const template = followup.templateId ? await prisma.waTemplate.findFirst({ where: { id: followup.templateId, organizationId: conversation.organizationId } }) : null;

  let messageId: string | null = null;
  try {
    if (windowOpen) {
      const rendered = renderTemplate(followup.text, values, setter.definition.firstMessage.fallbacks);
      messageId = (await prisma.waMessage.create({ data: { ...base, kind: "text", body: rendered.text, status: "QUEUED" } })).id;
    } else if (template?.status === "APPROVED") {
      const rendered = renderTemplate(template.body, values, setter.definition.firstMessage.fallbacks);
      messageId = (
        await prisma.waMessage.create({
          data: { ...base, kind: "template", templateId: template.id, templateParams: rendered.params, body: rendered.text, status: "QUEUED" },
        })
      ).id;
    } else {
      const reason: BlockReason = template ? "template_not_approved" : "template_missing";
      await prisma.waMessage.create({
        data: { ...base, kind: "template", body: followup.text, status: "BLOCKED", blockReason: reason, scheduledFor: null },
      });
      await timeline(conversation.organizationId, { leadId: conversation.leadId, contactId: conversation.contactId }, `Follow-up ${payload.step + 1} nicht gesendet: ${BLOCK_REASONS[reason]}`);
    }
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")) throw error;
    return "duplicate";
  }
  await prisma.waConversation.update({ where: { id: conversation.id }, data: { followupStep: payload.step + 1 } });
  if (messageId) await enqueueSend(messageId, scheduledFor, conversation.organizationId);
  await scheduleFollowup(conversation.id, new Date(payload.since), payload.step + 1, setter.definition);
  return messageId ? "queued" : "blocked";
}

/** Geplante Follow-ups eines Gesprächs stornieren (Lead hat geantwortet, Termin gebucht …). */
export async function cancelFollowups(conversationId: string, reason: BlockReason): Promise<void> {
  await prisma.waMessage.updateMany({
    where: { conversationId, status: "QUEUED", purpose: "followup" },
    data: { status: "CANCELLED", blockReason: reason },
  });
  await cancelJobs(`wa-followup:${conversationId}:`);
}

/* ── §7.5.6 Opt-out ────────────────────────────────────────────────────── */

export async function executeOptOut(conversationId: string, reason = "Opt-out per WhatsApp"): Promise<void> {
  const conversation = await prisma.$transaction(async (tx) => {
    await lockConversation(tx, conversationId);
    const updated = await tx.waConversation.update({
      where: { id: conversationId },
      data: { aiState: "STOPPED", optOutAt: new Date(), offeredSlots: Prisma.DbNull, awaitingReplySince: null },
    });
    await tx.waMessage.updateMany({
      where: { conversationId, status: "QUEUED" },
      data: { status: "CANCELLED", blockReason: "opted_out" },
    });
    return updated;
  });
  await cancelJobs(`wa-followup:${conversationId}:`);
  await cancelJobs(`wa-reply:${conversationId}`);
  await applyContactStop({
    organizationId: conversation.organizationId,
    leadId: conversation.leadId,
    contactId: conversation.contactId,
    phone: conversation.phone,
    reason,
  });
  await timeline(conversation.organizationId, { leadId: conversation.leadId, contactId: conversation.contactId }, "WhatsApp-Opt-out: Kontaktstopp gesetzt, keine weiteren Nachrichten");
  logInfo("setter.opt_out", { conversationId });
}

/* ── §7.10 Übergabe an einen Menschen ──────────────────────────────────── */

export function handoverText(address: "du" | "sie"): string {
  return address === "sie"
    ? "Vielen Dank! Ich gebe Ihr Anliegen an eine Kollegin bzw. einen Kollegen weiter, die oder der sich hier im Chat bei Ihnen meldet."
    : "Danke dir! Ich gebe dein Anliegen an eine Kollegin bzw. einen Kollegen weiter, die oder der sich hier im Chat bei dir meldet.";
}

export type HandoverSummary = {
  reason: string;
  createdAt: string;
  collected: { key: string; label: string; value: string }[];
  open: { key: string; label: string; required: boolean }[];
  qualification: { status: string | null; score: number | null };
  appointment: { id: string; startsAt: string; status: string } | null;
  lastMessages: { from: "lead" | "setter" | "mitarbeiter"; text: string; at: string }[];
};

const QUALIFICATION_LABELS: Record<string, string> = {
  qualified: "Qualifiziert",
  not_qualified: "Nicht qualifiziert",
  unknown: "Offen",
  review: "In Prüfung",
};

/** Zusammenfassung deterministisch aus gespeicherten Daten — keine KI-Interpretation. */
export async function buildHandoverSummary(conversationId: string, reason: string, definition: SetterDefinition): Promise<HandoverSummary> {
  const conversation = await prisma.waConversation.findUniqueOrThrow({ where: { id: conversationId } });
  const lead = conversation.leadId ? await prisma.lead.findUnique({ where: { id: conversation.leadId } }) : null;
  const known = knownAnswers(lead?.answers, conversation.collected);
  const questions = definition.qualification.questions;
  const appointment = await upcomingAppointment(conversation.organizationId, conversation.leadId);
  const messages = await prisma.waMessage.findMany({
    where: { conversationId, status: { in: ["SENT", "DELIVERED", "READ"] } },
    orderBy: { createdAt: "desc" },
    take: 6,
  });
  return {
    reason,
    createdAt: new Date().toISOString(),
    collected: questions.filter((question) => known[question.key]).map((question) => ({ key: question.key, label: question.label, value: known[question.key]!.slice(0, 300) })),
    open: questions.filter((question) => !known[question.key]).map((question) => ({ key: question.key, label: question.label, required: question.required })),
    qualification: { status: lead?.qualificationStatus ?? null, score: lead?.score ?? null },
    appointment: appointment ? { id: appointment.id, startsAt: appointment.startAt.toISOString(), status: "confirmed" } : null,
    lastMessages: messages
      .reverse()
      .map((message) => ({
        from: message.direction === "IN" ? ("lead" as const) : message.author === "user" ? ("mitarbeiter" as const) : ("setter" as const),
        text: message.body.slice(0, 240),
        at: (message.sentAt ?? message.createdAt).toISOString(),
      })),
  };
}

export function summaryText(summary: HandoverSummary, timeZone: string): string {
  const qualification = summary.qualification.status
    ? `${QUALIFICATION_LABELS[summary.qualification.status] ?? summary.qualification.status}${summary.qualification.score !== null ? ` · Score ${summary.qualification.score}` : ""}`
    : "noch keine";
  const lines = [
    "Übergabe-Zusammenfassung (WhatsApp-Setter, automatisch aus dem Gespräch erstellt)",
    `Grund: ${summary.reason}`,
    `Qualifizierung: ${qualification}`,
  ];
  if (summary.collected.length) lines.push("Erfasste Angaben:", ...summary.collected.map((entry) => `• ${entry.label}: ${entry.value}`));
  if (summary.open.length) lines.push(`Offene Kriterien: ${summary.open.map((entry) => `${entry.label}${entry.required ? " (Pflicht)" : ""}`).join(", ")}`);
  lines.push(`Termin: ${summary.appointment ? `${appointmentLabel(new Date(summary.appointment.startsAt), timeZone)} (bestätigt)` : "kein Termin"}`);
  if (summary.lastMessages.length) {
    lines.push("Letzte Nachrichten:");
    for (const message of summary.lastMessages) {
      const who = message.from === "lead" ? "Lead" : message.from === "mitarbeiter" ? "Team" : "Setter";
      lines.push(`${who} (${formatShort(new Date(message.at), timeZone).replace(" Uhr", "")}): ${message.text}`);
    }
  }
  return lines.join("\n");
}

export function knownAnswers(answers: unknown, collected: unknown): Record<string, string> {
  const known: Record<string, string> = {};
  if (Array.isArray(answers)) {
    for (const entry of answers) {
      if (entry && typeof entry === "object" && "key" in entry && "value" in entry) {
        const key = String((entry as { key: unknown }).key);
        const value = String((entry as { value: unknown }).value ?? "").trim();
        if (key && value) known[key] = value;
      }
    }
  }
  if (collected && typeof collected === "object" && !Array.isArray(collected)) {
    for (const [key, value] of Object.entries(collected as Record<string, unknown>)) {
      const text = String(value ?? "").trim();
      if (text) known[key] = text;
    }
  }
  return known;
}

/**
 * Übergabe: KI pausiert, geplante KI-Nachrichten storniert, Zusammenfassung
 * als Lead-Notiz, Benachrichtigung, Zeitleiste. Die Übergabenachricht selbst
 * darf trotz Pause raus (wenn das 24-h-Fenster offen ist).
 */
export async function handover(
  conversationId: string,
  reason: string,
  options: { message?: string | null; meta?: Record<string, unknown>; basedOnInboundAt?: string | null } = {},
): Promise<void> {
  const conversation = await prisma.waConversation.findUnique({ where: { id: conversationId } });
  if (!conversation) return;
  const setter = await resolveSetter(conversation.organizationId);
  const definition = setter?.definition;
  const summary = definition ? await buildHandoverSummary(conversationId, reason, definition) : null;
  const previous = conversation.handoverSummary as { reason?: string; createdAt?: string } | null;
  const repeated = Boolean(previous?.reason === reason && previous.createdAt && Date.now() - new Date(previous.createdAt).getTime() < 60_000);

  let handoverMessageId: string | null = null;
  await prisma.$transaction(async (tx) => {
    await lockConversation(tx, conversationId);
    await tx.waConversation.update({
      where: { id: conversationId },
      data: {
        aiState: conversation.aiState === "STOPPED" ? "STOPPED" : "PAUSED",
        handoverReason: reason,
        handoverSummary: (summary ?? Prisma.DbNull) as Prisma.InputJsonValue,
        awaitingReplySince: null,
      },
    });
    await tx.waMessage.updateMany({
      where: { conversationId, status: "QUEUED", purpose: { in: ["followup", "reply", "reminder"] } },
      data: { status: "CANCELLED", blockReason: "ai_paused" },
    });
    if (options.message && conversation.aiState !== "STOPPED" && isServiceWindowOpen(conversation.lastInboundAt)) {
      const created = await tx.waMessage.create({
        data: {
          organizationId: conversation.organizationId,
          conversationId,
          direction: "OUT",
          author: "ai",
          body: options.message,
          kind: "text",
          purpose: "handover",
          status: "QUEUED",
          scheduledFor: new Date(),
          idempotencyKey: `handover:${conversationId}:${options.basedOnInboundAt ?? Date.now()}`,
          meta: { setterVersionNo: setter?.versionNo ?? null, reason },
        },
      });
      handoverMessageId = created.id;
    }
  });
  await cancelJobs(`wa-followup:${conversationId}:`);
  if (handoverMessageId) await enqueueSend(handoverMessageId, new Date(), conversation.organizationId, 5);

  const ctx = await setterSystemContext(conversation.organizationId);
  const lead = conversation.leadId ? await prisma.lead.findUnique({ where: { id: conversation.leadId } }) : null;
  if (summary && lead && !lead.deletedAt && !repeated && definition) {
    await createNote(ctx, { leadId: lead.id, body: summaryText(summary, definition.timing.timezone) }).catch((error) =>
      logWarn("setter.handover_note_failed", { conversationId, error: (error as Error).message }),
    );
  }
  const shortInfo = summary
    ? [
        summary.open.length ? `${summary.open.length} offene Kriterien` : null,
        summary.appointment ? "Termin gebucht" : null,
      ]
        .filter(Boolean)
        .join(" · ")
    : "";
  const recipients = await conversationRecipients(conversation.organizationId, {
    humanOwnerId: conversation.humanOwnerId,
    leadOwnerId: lead?.ownerId,
    staffUserId: definition?.booking.staffUserId,
  });
  await notifyUsers(ctx, recipients, {
    type: "SETTER_HANDOVER",
    title: "WhatsApp-Gespräch braucht dich",
    body: [reason, shortInfo].filter(Boolean).join(" · "),
    link: `/leads/setter?c=${conversationId}`,
    entityType: "Lead",
    entityId: lead?.id,
    dedupeKey: `handover:${conversationId}:${Math.floor(Date.now() / 60_000)}`,
  });
  await timeline(conversation.organizationId, { leadId: conversation.leadId, contactId: conversation.contactId }, `WhatsApp-Setter an Mensch übergeben: ${reason}`, undefined, options.meta);
}

/** Zeitleiste von außen (Inbox, Antwort, Buchung). */
export async function setterTimeline(organizationId: string, links: { leadId?: string | null; contactId?: string | null }, subject: string, body?: string, metadata?: Record<string, unknown>) {
  await timeline(organizationId, links, subject, body, metadata);
}

export type { ActorContext };
