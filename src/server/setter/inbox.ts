import "server-only";
import { z } from "zod";
import { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/db";
import { assertPermission, type ActorContext } from "@/lib/context";
import { assertFound, scope } from "@/lib/tenant";
import { writeAudit } from "@/lib/audit";
import { Conflict, ValidationError } from "@/lib/api/errors";
import { cancelJobs, enqueue } from "@/server/jobs/queue";
import { renderTemplate } from "@/lib/setter/rules";
import { isServiceWindowOpen, SERVICE_WINDOW_MS } from "@/lib/setter/time";
import { AI_PURPOSES, AI_STATE_LABELS, MESSAGE_STATUS_LABELS, PURPOSE_LABELS, blockReasonLabel } from "@/lib/setter/codes";
import { SETTER_SOURCES, templateValues } from "@/lib/setter/definition";
import { appointmentLabel } from "@/lib/setter/slots";
import { resolveSetter } from "./config";
import { enqueueSend, knownAnswers, lockConversation, setterTimeline, summaryText, type HandoverSummary } from "./engine";
import { upcomingAppointment } from "./lead-state";
import { resolveConnection } from "./whatsapp/adapter";

/**
 * Team-Inbox (Leitfaden §7.15): Gespräche ansehen, übernehmen (KI pausiert
 * atomar), selbst schreiben (gleiche Regeln), an die KI zurückgeben,
 * zuweisen, schließen.
 */

export const conversationListSchema = z.object({
  filter: z.enum(["all", "ai", "paused", "stopped", "hot", "unread", "closed", "mine"]).default("all"),
  search: z.string().trim().max(100).optional(),
  source: z.enum(SETTER_SOURCES).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(5).max(100).default(30),
});

export async function listConversations(ctx: ActorContext, input: z.input<typeof conversationListSchema>) {
  assertPermission(ctx, "setter.read");
  const query = conversationListSchema.parse(input);
  const filters: Prisma.WaConversationWhereInput[] = [{ ...scope(ctx), isSimulation: false }];
  if (query.filter === "closed") filters.push({ status: "CLOSED" });
  else filters.push({ status: "OPEN" });
  if (query.filter === "ai") filters.push({ aiState: "ACTIVE" });
  if (query.filter === "paused") filters.push({ aiState: "PAUSED" });
  if (query.filter === "stopped") filters.push({ aiState: "STOPPED" });
  if (query.filter === "hot") filters.push({ hotSince: { not: null } });
  if (query.filter === "unread") filters.push({ unreadCount: { gt: 0 } });
  if (query.filter === "mine") filters.push({ humanOwnerId: ctx.userId });
  if (query.source) filters.push({ source: query.source });
  if (query.search) {
    const term = query.search;
    filters.push({
      OR: [
        { phone: { contains: term.replace(/\s/g, "") } },
        { lastMessagePreview: { contains: term, mode: "insensitive" } },
        { lead: { OR: [{ firstName: { contains: term, mode: "insensitive" } }, { lastName: { contains: term, mode: "insensitive" } }, { companyName: { contains: term, mode: "insensitive" } }] } },
      ],
    });
  }
  const where = { AND: filters };
  const [rows, total] = await Promise.all([
    prisma.waConversation.findMany({
      where,
      orderBy: [{ lastMessageAt: { sort: "desc", nulls: "last" } }, { createdAt: "desc" }],
      skip: (query.page - 1) * query.pageSize,
      take: query.pageSize,
      include: { lead: { select: { id: true, firstName: true, lastName: true, companyName: true, qualificationStatus: true, score: true } } },
    }),
    prisma.waConversation.count({ where }),
  ]);
  const owners = await prisma.user.findMany({
    where: { id: { in: rows.map((row) => row.humanOwnerId).filter((id): id is string => Boolean(id)) } },
    select: { id: true, name: true },
  });
  return {
    items: rows.map((row) => ({
      id: row.id,
      name: [row.lead?.firstName, row.lead?.lastName].filter(Boolean).join(" ") || row.phone,
      company: row.lead?.companyName ?? null,
      phone: row.phone,
      leadId: row.leadId,
      preview: row.lastMessagePreview,
      lastMessageAt: row.lastMessageAt?.toISOString() ?? null,
      aiState: row.aiState,
      aiStateLabel: AI_STATE_LABELS[row.aiState],
      phase: row.phase,
      unreadCount: row.unreadCount,
      hot: Boolean(row.hotSince),
      source: row.source,
      status: row.status,
      handoverReason: row.handoverReason,
      owner: owners.find((owner) => owner.id === row.humanOwnerId)?.name ?? null,
      qualificationStatus: row.lead?.qualificationStatus ?? null,
      score: row.lead?.score ?? null,
    })),
    total,
    page: query.page,
    pageSize: query.pageSize,
  };
}

export async function getConversation(ctx: ActorContext, id: string) {
  assertPermission(ctx, "setter.read");
  const conversation = assertFound(
    await prisma.waConversation.findFirst({ where: { id, ...scope(ctx), isSimulation: false } }),
    "Das Gespräch wurde nicht gefunden.",
  );
  const [messages, lead, setter, connection, templates] = await Promise.all([
    prisma.waMessage.findMany({ where: { conversationId: id }, orderBy: { createdAt: "asc" }, take: 500 }),
    conversation.leadId
      ? prisma.lead.findUnique({ where: { id: conversation.leadId }, select: { id: true, firstName: true, lastName: true, email: true, companyName: true, qualificationStatus: true, score: true, answers: true, ownerId: true, contactStoppedAt: true } })
      : null,
    resolveSetter(ctx.organizationId),
    resolveConnection(ctx.organizationId),
    prisma.waTemplate.findMany({ where: { ...scope(ctx), status: "APPROVED" }, select: { id: true, name: true, body: true, purpose: true } }),
  ]);
  const templateNames = new Map(templates.map((template) => [template.id, template.name]));
  const authors = await prisma.user.findMany({
    where: { id: { in: [...messages.map((message) => message.authorUserId), conversation.humanOwnerId].filter((value): value is string => Boolean(value)) } },
    select: { id: true, name: true },
  });
  const timeZone = setter?.definition.timing.timezone ?? "Europe/Berlin";
  const known = knownAnswers(lead?.answers, conversation.collected);
  const questions = setter?.definition.qualification.questions ?? [];
  const appointment = await upcomingAppointment(ctx.organizationId, conversation.leadId);
  const windowOpen = isServiceWindowOpen(conversation.lastInboundAt);
  return {
    id: conversation.id,
    phone: conversation.phone,
    status: conversation.status,
    aiState: conversation.aiState,
    aiStateLabel: AI_STATE_LABELS[conversation.aiState],
    phase: conversation.phase,
    phaseLabel: setter?.definition.phases.find((phase) => phase.key === conversation.phase)?.label ?? conversation.phase,
    source: conversation.source,
    optOutAt: conversation.optOutAt?.toISOString() ?? null,
    handoverReason: conversation.handoverReason,
    handoverSummary: summaryOf(conversation.handoverSummary, timeZone),
    hotReason: conversation.hotSince ? conversation.hotReason : null,
    owner: authors.find((author) => author.id === conversation.humanOwnerId) ?? null,
    windowOpen,
    windowUntil: conversation.lastInboundAt ? new Date(conversation.lastInboundAt.getTime() + SERVICE_WINDOW_MS).toISOString() : null,
    sandbox: connection?.mode === "SANDBOX",
    lead: lead
      ? {
          id: lead.id,
          name: [lead.firstName, lead.lastName].filter(Boolean).join(" ") || conversation.phone,
          email: lead.email,
          company: lead.companyName,
          qualificationStatus: lead.qualificationStatus,
          score: lead.score,
          contactStopped: Boolean(lead.contactStoppedAt),
        }
      : null,
    collected: questions.map((question) => ({ key: question.key, label: question.label, value: known[question.key] ?? null, required: question.required })),
    appointment: appointment ? { id: appointment.id, label: appointmentLabel(appointment.startAt, timeZone) } : null,
    templates: templates.map((template) => ({ id: template.id, name: template.name, purpose: template.purpose, body: template.body })),
    messages: messages.map((message) => ({
      id: message.id,
      direction: message.direction,
      author: message.author,
      authorName: authors.find((author) => author.id === message.authorUserId)?.name ?? null,
      body: message.body,
      kind: message.kind,
      purpose: message.purpose,
      purposeLabel: PURPOSE_LABELS[message.purpose] ?? message.purpose,
      status: message.status,
      statusLabel: MESSAGE_STATUS_LABELS[message.status] ?? message.status,
      blockReason: message.blockReason,
      blockReasonLabel: blockReasonLabel(message.blockReason),
      error: message.error,
      templateName: message.templateId ? (templateNames.get(message.templateId) ?? null) : null,
      scheduledFor: message.scheduledFor?.toISOString() ?? null,
      sentAt: message.sentAt?.toISOString() ?? null,
      createdAt: message.createdAt.toISOString(),
      sandbox: Boolean((message.meta as Record<string, unknown> | null)?.isSandbox),
    })),
  };
}

function summaryOf(value: unknown, timeZone: string): string | null {
  if (!value || typeof value !== "object" || !("qualification" in value)) return null;
  try {
    return summaryText(value as HandoverSummary, timeZone);
  } catch {
    return null;
  }
}

async function loadOwned(ctx: ActorContext, id: string) {
  return assertFound(await prisma.waConversation.findFirst({ where: { id, ...scope(ctx), isSimulation: false } }), "Das Gespräch wurde nicht gefunden.");
}

/** Übernehmen: in einer Transaktion KI pausieren und geplante KI-Nachrichten stornieren. */
export async function takeOverConversation(ctx: ActorContext, id: string) {
  assertPermission(ctx, "whatsapp.send");
  const conversation = await loadOwned(ctx, id);
  await prisma.$transaction(async (tx) => {
    await lockConversation(tx, id);
    await tx.waMessage.updateMany({
      where: { conversationId: id, status: "QUEUED", author: "ai", purpose: { in: [...AI_PURPOSES, "handover"] } },
      data: { status: "CANCELLED", blockReason: "ai_paused" },
    });
    const current = await tx.waConversation.findUniqueOrThrow({ where: { id } });
    await tx.waConversation.update({
      where: { id },
      data: {
        aiState: current.aiState === "STOPPED" ? "STOPPED" : "PAUSED",
        humanOwnerId: ctx.userId,
        takenOverAt: new Date(),
        handoverReason: current.aiState === "STOPPED" ? current.handoverReason : "Manuell übernommen",
        awaitingReplySince: null,
      },
    });
  });
  await cancelJobs(`wa-followup:${id}:`);
  await cancelJobs(`wa-reply:${id}`);
  await setterTimeline(ctx.organizationId, { leadId: conversation.leadId, contactId: conversation.contactId }, `WhatsApp-Gespräch übernommen von ${ctx.name}`);
  await writeAudit(ctx, { action: "setter.conversation_taken_over", entityType: "WaConversation", entityId: id });
  return getConversation(ctx, id);
}

export const manualMessageSchema = z.object({
  text: z.string().trim().max(4096).optional(),
  templateId: z.string().max(40).optional(),
  requestId: z.string().trim().min(8).max(80),
});

/** Selbst schreiben: übernimmt automatisch; freier Text nur im 24-h-Fenster, sonst genehmigte Vorlage. */
export async function sendManualMessage(ctx: ActorContext, id: string, input: z.input<typeof manualMessageSchema>) {
  assertPermission(ctx, "whatsapp.send");
  const data = manualMessageSchema.parse(input);
  let conversation = await loadOwned(ctx, id);
  if (conversation.optOutAt || conversation.aiState === "STOPPED") throw Conflict("Der Lead hat sich abgemeldet (Opt-out). Es dürfen keine Nachrichten mehr gesendet werden.");
  if (conversation.status !== "OPEN") throw Conflict("Das Gespräch ist geschlossen.");
  if (conversation.aiState === "ACTIVE") {
    await takeOverConversation(ctx, id);
    conversation = await loadOwned(ctx, id);
  }
  const lead = conversation.leadId ? await prisma.lead.findUnique({ where: { id: conversation.leadId } }) : null;
  let body: string;
  let kind = "text";
  let templateId: string | null = null;
  let params: string[] = [];
  if (data.templateId) {
    const template = await prisma.waTemplate.findFirst({ where: { id: data.templateId, ...scope(ctx) } });
    if (!template || template.status !== "APPROVED") throw ValidationError("Bitte eine von Meta genehmigte Vorlage wählen.");
    const setter = await resolveSetter(ctx.organizationId);
    const rendered = renderTemplate(
      template.body,
      templateValues({ firstName: lead?.firstName, lastName: lead?.lastName, offer: setter?.definition.offer.name || null, company: setter?.company }),
      setter?.definition.firstMessage.fallbacks ?? {},
    );
    body = rendered.text;
    kind = "template";
    templateId = template.id;
    params = rendered.params;
  } else {
    if (!data.text) throw ValidationError("Bitte eine Nachricht eingeben.");
    if (!isServiceWindowOpen(conversation.lastInboundAt)) {
      throw ValidationError("Das 24-Stunden-Fenster ist abgelaufen – wähle eine genehmigte Vorlage.");
    }
    body = data.text;
  }
  try {
    const message = await prisma.waMessage.create({
      data: {
        organizationId: ctx.organizationId,
        conversationId: id,
        direction: "OUT",
        author: "user",
        authorUserId: ctx.userId,
        body,
        kind,
        templateId,
        templateParams: params,
        purpose: "manual",
        status: "QUEUED",
        scheduledFor: new Date(),
        idempotencyKey: `manual:${data.requestId}`,
      },
    });
    await enqueueSend(message.id, new Date(), ctx.organizationId, 10);
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")) throw error;
  }
  return getConversation(ctx, id);
}

/** An die KI zurückgeben: nie nach Opt-out; ist die letzte Nachricht vom Lead und das Fenster offen, frische Antwort. */
export async function resumeAi(ctx: ActorContext, id: string) {
  assertPermission(ctx, "whatsapp.send");
  const conversation = await loadOwned(ctx, id);
  if (conversation.optOutAt || conversation.aiState === "STOPPED") throw Conflict("Nach einem Opt-out kann die KI nicht übernehmen.");
  const setter = await resolveSetter(ctx.organizationId);
  if (!setter?.active) throw ValidationError("Der Setter ist nicht aktiv.");
  await prisma.waConversation.update({
    where: { id },
    data: { aiState: "ACTIVE", handoverReason: null, takenOverAt: null },
  });
  const last = await prisma.waMessage.findFirst({
    where: { conversationId: id, OR: [{ direction: "IN" }, { status: { in: ["SENT", "DELIVERED", "READ", "QUEUED", "SENDING"] } }] },
    orderBy: { createdAt: "desc" },
  });
  if (last?.direction === "IN" && isServiceWindowOpen(conversation.lastInboundAt)) {
    await enqueue("setter.reply", { conversationId: id }, { singletonKey: `wa-reply:${id}`, maxAttempts: 3, priority: 5, organizationId: ctx.organizationId });
  }
  await setterTimeline(ctx.organizationId, { leadId: conversation.leadId, contactId: conversation.contactId }, "WhatsApp-Gespräch an die KI zurückgegeben");
  await writeAudit(ctx, { action: "setter.conversation_resumed", entityType: "WaConversation", entityId: id });
  return getConversation(ctx, id);
}

export async function assignConversation(ctx: ActorContext, id: string, userId: string | null) {
  assertPermission(ctx, "whatsapp.send");
  await loadOwned(ctx, id);
  if (userId) {
    const member = await prisma.membership.findFirst({ where: { organizationId: ctx.organizationId, userId, status: "ACTIVE" }, select: { id: true } });
    if (!member) throw ValidationError("Diese Person gehört nicht zum Arbeitsbereich.");
  }
  await prisma.waConversation.update({ where: { id }, data: { humanOwnerId: userId } });
  return getConversation(ctx, id);
}

export async function markConversationRead(ctx: ActorContext, id: string) {
  assertPermission(ctx, "setter.read");
  await loadOwned(ctx, id);
  await prisma.waConversation.update({ where: { id }, data: { unreadCount: 0 } });
  return { ok: true };
}

/** Schließen: Geplantes storniert; eine neue Nachricht des Kontakts öffnet ein neues Gespräch. */
export async function closeConversation(ctx: ActorContext, id: string) {
  assertPermission(ctx, "whatsapp.send");
  const conversation = await loadOwned(ctx, id);
  await prisma.$transaction(async (tx) => {
    await lockConversation(tx, id);
    await tx.waMessage.updateMany({ where: { conversationId: id, status: "QUEUED" }, data: { status: "CANCELLED", blockReason: "conversation_closed" } });
    await tx.waConversation.update({ where: { id }, data: { status: "CLOSED", openKey: null, closedAt: new Date(), awaitingReplySince: null } });
  });
  await cancelJobs(`wa-followup:${id}:`);
  await cancelJobs(`wa-reply:${id}`);
  await setterTimeline(ctx.organizationId, { leadId: conversation.leadId, contactId: conversation.contactId }, "WhatsApp-Gespräch geschlossen");
  await writeAudit(ctx, { action: "setter.conversation_closed", entityType: "WaConversation", entityId: id });
  return { ok: true };
}
