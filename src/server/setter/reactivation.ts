import "server-only";
import { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/db";
import { assertPermission, type ActorContext } from "@/lib/context";
import { writeAudit } from "@/lib/audit";
import { ValidationError } from "@/lib/api/errors";
import { templateValues } from "@/lib/setter/definition";
import { renderTemplate } from "@/lib/setter/rules";
import { nextBusinessTime } from "@/lib/setter/time";
import type { ReactivationCriteria, ReactivationSegment, ReactivationSkipReason } from "@/lib/setter/reactivation";
import { resolveSetter } from "./config";
import { ensureConversation, enqueueSend } from "./engine";
import { hasWhatsappOptIn, isSuppressed, leadPhone } from "./lead-state";
import { adapterReady, resolveConnection } from "./whatsapp/adapter";

/**
 * Reaktivierung von Bestandsleads (Leitfaden §7.14): Vorschau ohne Versand,
 * Start nur mit genehmigter Vorlage und ausdrücklicher Bestätigung. Das
 * Tageslimit greift beim Versand und verteilt den Rest auf die Folgetage.
 */

const DAY = 86_400_000;
const SCAN_LIMIT = 3_000;
const CUSTOMER_STATUSES = ["converted", "won", "customer"];

type Candidate = { id: string; organizationId: string; contactId: string | null; source: string | null; phone: string | null; firstName: string | null; lastName: string | null; whatsappConsentAt: Date | null };

type Selection = {
  selected: { lead: Candidate; phone: string }[];
  skipped: Partial<Record<ReactivationSkipReason, number>>;
  considered: number;
};

async function select(organizationId: string, criteria: ReactivationCriteria, now = new Date()): Promise<Selection> {
  const cutoff = new Date(now.getTime() - criteria.minAgeDays * DAY);
  const leads = await prisma.lead.findMany({
    where: {
      organizationId,
      deletedAt: null,
      isTest: false,
      duplicateOfLeadId: null,
      contactStoppedAt: null,
      convertedAt: null,
      status: { notIn: CUSTOMER_STATUSES },
      createdAt: { lte: cutoff },
    },
    orderBy: { createdAt: "desc" },
    take: SCAN_LIMIT,
    select: { id: true, organizationId: true, contactId: true, source: true, phone: true, firstName: true, lastName: true, whatsappConsentAt: true },
  });
  // Je Kontakt nur der jüngste Lead.
  const seen = new Set<string>();
  const latest = leads.filter((lead) => {
    if (!lead.contactId) return true;
    if (seen.has(lead.contactId)) return false;
    seen.add(lead.contactId);
    return true;
  });
  const ids = latest.map((lead) => lead.id);

  const [conversations, meetings] = await Promise.all([
    prisma.waConversation.findMany({
      where: { organizationId, leadId: { in: ids } },
      select: { leadId: true, status: true, aiState: true, optOutAt: true, lastInboundAt: true, lastOutboundAt: true },
    }),
    prisma.meeting.findMany({
      where: { organizationId, leadId: { in: ids }, deletedAt: null, status: { in: ["SCHEDULED", "COMPLETED", "NO_SHOW"] } },
      select: { leadId: true, status: true, startAt: true },
      orderBy: { startAt: "desc" },
    }),
  ]);
  const byLead = <T extends { leadId: string | null }>(rows: T[]) => {
    const map = new Map<string, T[]>();
    for (const row of rows) if (row.leadId) map.set(row.leadId, [...(map.get(row.leadId) ?? []), row]);
    return map;
  };
  const conversationsOf = byLead(conversations);
  const meetingsOf = byLead(meetings);

  const inSegment = (lead: Candidate, segment: ReactivationSegment): boolean => {
    const own = conversationsOf.get(lead.id) ?? [];
    const ownMeetings = meetingsOf.get(lead.id) ?? [];
    if (segment === "not_reached") return own.some((conversation) => conversation.lastOutboundAt) && own.every((conversation) => !conversation.lastInboundAt);
    if (segment === "no_appointment") return ownMeetings.length === 0;
    const latestMeeting = ownMeetings[0];
    return latestMeeting?.status === "NO_SHOW";
  };

  const skipped: Selection["skipped"] = {};
  const skip = (reason: ReactivationSkipReason) => (skipped[reason] = (skipped[reason] ?? 0) + 1);
  const selected: Selection["selected"] = [];
  let considered = 0;
  for (const lead of latest) {
    if (!inSegment(lead, criteria.segment)) continue;
    considered++;
    const own = conversationsOf.get(lead.id) ?? [];
    const ownMeetings = meetingsOf.get(lead.id) ?? [];
    if (ownMeetings.some((meeting) => meeting.status === "SCHEDULED" && meeting.startAt > now)) { skip("appointment_upcoming"); continue; }
    if (own.some((conversation) => conversation.optOutAt)) { skip("opted_out"); continue; }
    if (own.some((conversation) => conversation.status === "OPEN" && conversation.aiState !== "ACTIVE")) { skip("conversation_paused"); continue; }
    if (own.some((conversation) => conversation.lastOutboundAt && conversation.lastOutboundAt > cutoff)) { skip("recently_contacted"); continue; }
    const phone = await leadPhone(lead);
    if (!phone) { skip("no_phone"); continue; }
    if (!(await hasWhatsappOptIn(lead))) { skip("no_opt_in"); continue; }
    if (await isSuppressed(organizationId, phone)) { skip("suppressed"); continue; }
    if (selected.length >= criteria.maxLeads) { skip("limit"); continue; }
    selected.push({ lead, phone });
  }
  return { selected, skipped, considered };
}

export async function previewReactivation(ctx: ActorContext, criteria: ReactivationCriteria) {
  assertPermission(ctx, "setter.manage");
  const result = await select(ctx.organizationId, criteria);
  return {
    considered: result.considered,
    selected: result.selected.length,
    skipped: result.skipped,
    sample: result.selected.slice(0, 5).map(({ lead }) => ({ id: lead.id, name: [lead.firstName, lead.lastName].filter(Boolean).join(" ") || "Ohne Namen" })),
  };
}

export async function listReactivations(ctx: ActorContext) {
  assertPermission(ctx, "setter.read");
  const runs = await prisma.setterReactivation.findMany({ where: { organizationId: ctx.organizationId }, orderBy: { createdAt: "desc" }, take: 10 });
  return runs.map((run) => ({ ...run, skipped: (run.skipped ?? {}) as Partial<Record<ReactivationSkipReason, number>>, createdAt: run.createdAt.toISOString(), finishedAt: run.finishedAt?.toISOString() ?? null }));
}

export async function startReactivation(ctx: ActorContext, input: ReactivationCriteria & { templateId: string }) {
  assertPermission(ctx, "setter.manage");
  const setter = await resolveSetter(ctx.organizationId);
  if (!setter?.active) throw ValidationError("Der Setter ist nicht aktiv. Bitte zuerst freigeben und aktivieren.");
  const template = await prisma.waTemplate.findFirst({ where: { id: input.templateId, organizationId: ctx.organizationId } });
  if (!template) throw ValidationError("Die Vorlage gibt es nicht.");
  if (template.status !== "APPROVED") throw ValidationError(`Die Vorlage „${template.name}“ ist noch nicht von Meta genehmigt.`);
  const connection = await resolveConnection(ctx.organizationId);
  if (!connection || !adapterReady(connection)) throw ValidationError("Es ist keine sendebereite WhatsApp-Verbindung eingerichtet.");

  const selection = await select(ctx.organizationId, input);
  const run = await prisma.setterReactivation.create({
    data: {
      organizationId: ctx.organizationId,
      segment: input.segment,
      minAgeDays: input.minAgeDays,
      maxLeads: input.maxLeads,
      templateId: template.id,
      status: "running",
      selected: selection.selected.length,
      createdById: ctx.userId,
    },
  });

  const definition = setter.definition;
  const scheduledFor = nextBusinessTime(new Date(), definition.timing.businessHours, definition.timing.timezone);
  const skipped = { ...selection.skipped };
  let queued = 0;
  for (const { lead, phone } of selection.selected) {
    const conversation = await ensureConversation({ lead, phone, connectionId: connection.id, setterVersionNo: setter.versionNo, definition });
    const rendered = renderTemplate(
      template.body,
      templateValues({ firstName: lead.firstName, lastName: lead.lastName, offer: definition.offer.name || null, company: setter.company }),
      definition.firstMessage.fallbacks,
    );
    try {
      const message = await prisma.waMessage.create({
        data: {
          organizationId: ctx.organizationId,
          conversationId: conversation.id,
          direction: "OUT",
          author: "ai",
          body: rendered.text,
          templateId: template.id,
          templateParams: rendered.params,
          kind: "template",
          purpose: "reactivation",
          status: "QUEUED",
          scheduledFor,
          idempotencyKey: `react:${run.id}:${lead.id}`,
          meta: { reactivationId: run.id, setterVersionNo: setter.versionNo, isSandbox: connection.mode === "SANDBOX" },
        },
      });
      await enqueueSend(message.id, scheduledFor, ctx.organizationId);
      queued++;
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")) throw error;
      skipped.already_queued = (skipped.already_queued ?? 0) + 1;
    }
  }
  const finished = await prisma.setterReactivation.update({
    where: { id: run.id },
    data: { status: "completed", queued, skipped: skipped as Prisma.InputJsonValue, finishedAt: new Date() },
  });
  await writeAudit(ctx, { action: "setter.reactivation_started", entityType: "SetterReactivation", entityId: run.id, after: { segment: input.segment, selected: selection.selected.length, queued } });
  return { ...finished, skipped, createdAt: finished.createdAt.toISOString(), finishedAt: finished.finishedAt?.toISOString() ?? null, scheduledFor: scheduledFor.toISOString() };
}
