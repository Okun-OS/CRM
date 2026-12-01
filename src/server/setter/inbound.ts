import "server-only";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/db";
import { assertPermission, type ActorContext } from "@/lib/context";
import { assertFound, scope } from "@/lib/tenant";
import { ValidationError } from "@/lib/api/errors";
import { logInfo, logWarn } from "@/lib/logger";
import { detectOptOut, normalizePhone } from "@/lib/setter/rules";
import { activePhases } from "@/lib/setter/definition";
import { createContact } from "@/server/services/contacts";
import { enqueue } from "@/server/jobs/queue";
import { resolveSetter } from "./config";
import { setterSystemContext } from "./context";
import { advanceLeadStatus } from "./lead-state";
import { conversationRecipients, notifyUsers } from "./notify";
import { cancelFollowups, executeOptOut, handover, handoverText, lockConversation, openKeyFor } from "./engine";

/**
 * Eingang über den WhatsApp-Webhook (Leitfaden §7.5): Nachrichten und
 * Zustellstatus. Signatur, Größe und Routing prüft die Route; hier wird
 * dedupliziert, gespeichert und entschieden, was als Nächstes passiert.
 */

const webhookSchema = z.object({
  object: z.string(),
  entry: z
    .array(
      z.object({
        id: z.string().optional(),
        changes: z
          .array(z.object({ field: z.string(), value: z.record(z.string(), z.unknown()).optional() }))
          .default([]),
      }),
    )
    .default([]),
});

type InboundMessage = {
  id: string;
  from: string;
  timestamp?: string;
  type?: string;
  text?: { body?: string };
  button?: { text?: string };
  interactive?: { button_reply?: { title?: string }; list_reply?: { title?: string } };
};

type StatusUpdate = {
  id?: string;
  status?: string;
  timestamp?: string;
  biz_opaque_callback_data?: string;
  errors?: { title?: string; message?: string; error_data?: { details?: string } }[];
};

export type WebhookResult = { ok: true; messages: number; statuses: number; duplicates: number; ignored: number };

export async function recordWhatsAppWebhook(payload: unknown): Promise<WebhookResult> {
  const result: WebhookResult = { ok: true, messages: 0, statuses: 0, duplicates: 0, ignored: 0 };
  const parsed = webhookSchema.safeParse(payload);
  if (!parsed.success || parsed.data.object !== "whatsapp_business_account") return result;

  for (const entry of parsed.data.entry) {
    for (const change of entry.changes) {
      if (change.field !== "messages" || !change.value) continue;
      const value = change.value as {
        metadata?: { phone_number_id?: string };
        contacts?: { wa_id?: string; profile?: { name?: string } }[];
        messages?: InboundMessage[];
        statuses?: StatusUpdate[];
      };
      const phoneNumberId = value.metadata?.phone_number_id;
      const connection = phoneNumberId
        ? await prisma.waConnection.findFirst({ where: { phoneNumberId, status: "CONNECTED", mode: "LIVE" }, select: { id: true, organizationId: true } })
        : null;

      for (const message of value.messages ?? []) {
        if (!message?.id) continue;
        const fresh = await markEvent(message.id, connection?.organizationId ?? null, "message", connection ? "processed" : "ignored", connection ? null : "Rufnummer keiner aktiven Verbindung zugeordnet");
        if (!fresh) {
          result.duplicates++;
          continue;
        }
        if (!connection) {
          result.ignored++;
          continue;
        }
        const profile = value.contacts?.find((contact) => contact.wa_id === message.from)?.profile?.name ?? null;
        const stored = await processInboundMessage({
          organizationId: connection.organizationId,
          connectionId: connection.id,
          externalMessageId: message.id,
          from: message.from,
          profileName: profile,
          ...extractText(message),
          sentAt: message.timestamp ? new Date(Number(message.timestamp) * 1000) : new Date(),
        });
        if (stored === "duplicate") result.duplicates++;
        else result.messages++;
      }

      for (const status of value.statuses ?? []) {
        if (!connection) {
          result.ignored++;
          continue;
        }
        await applyStatus(connection.organizationId, status);
        result.statuses++;
      }
    }
  }
  return result;
}

async function markEvent(externalEventId: string, organizationId: string | null, eventType: string, status: string, error: string | null): Promise<boolean> {
  try {
    await prisma.waWebhookEvent.create({ data: { provider: "whatsapp", externalEventId, organizationId, eventType, status, error } });
    return true;
  } catch (cause) {
    if (cause instanceof Prisma.PrismaClientKnownRequestError && cause.code === "P2002") return false;
    throw cause;
  }
}

export function extractText(message: InboundMessage): { text: string; media: boolean } {
  if (message.text?.body) return { text: message.text.body, media: false };
  if (message.button?.text) return { text: message.button.text, media: false };
  const reply = message.interactive?.button_reply?.title ?? message.interactive?.list_reply?.title;
  if (reply) return { text: reply, media: false };
  return { text: `[${message.type ?? "unbekannt"} – Medieninhalte werden nicht automatisch verarbeitet]`, media: true };
}

const STATUS_RANK: Record<string, number> = { SENT: 1, DELIVERED: 2, READ: 3 };

/** Status nur vorwärts (sent < delivered < read); „failed“ nur vor der Zustellung. */
async function applyStatus(organizationId: string, status: StatusUpdate): Promise<void> {
  const byId = status.id ? await prisma.waMessage.findUnique({ where: { externalMessageId: status.id } }) : null;
  const message =
    byId ??
    (status.biz_opaque_callback_data
      ? await prisma.waMessage.findUnique({
          where: { organizationId_idempotencyKey: { organizationId, idempotencyKey: status.biz_opaque_callback_data } },
        })
      : null);
  if (!message || message.organizationId !== organizationId) return;
  const at = status.timestamp ? new Date(Number(status.timestamp) * 1000) : new Date();
  const value = (status.status ?? "").toUpperCase();
  const data: Prisma.WaMessageUpdateInput = {};
  if (!message.externalMessageId && status.id) data.externalMessageId = status.id;

  if (value === "FAILED") {
    if (!["DELIVERED", "READ"].includes(message.status)) {
      const error = status.errors?.[0];
      data.status = "FAILED";
      data.error = [error?.title, error?.message, error?.error_data?.details].filter(Boolean).join(": ") || "Von WhatsApp als fehlgeschlagen gemeldet";
    }
  } else if (STATUS_RANK[value]) {
    const current = STATUS_RANK[message.status] ?? 0;
    // Klärt auch ungeklärte Sendungen: Meta bestätigt die Zustellung.
    if (STATUS_RANK[value] > current || message.status === "FAILED" || message.status === "SENDING") {
      data.status = value as "SENT" | "DELIVERED" | "READ";
      if (message.status === "FAILED" || message.status === "SENDING") data.error = null;
      if (!message.sentAt) data.sentAt = at;
    }
    if (value === "DELIVERED" && !message.deliveredAt) data.deliveredAt = at;
    if (value === "READ") {
      if (!message.readAt) data.readAt = at;
      if (!message.deliveredAt) data.deliveredAt = at;
    }
  }
  if (Object.keys(data).length) await prisma.waMessage.update({ where: { id: message.id }, data });
}

/* ── Nachricht des Leads speichern und weiterreichen ──────────────────── */

export type InboundInput = {
  organizationId: string;
  connectionId: string;
  externalMessageId: string;
  from: string;
  profileName: string | null;
  text: string;
  media: boolean;
  sentAt: Date;
};

async function findOrCreateContact(organizationId: string, phone: string, profileName: string | null): Promise<{ contactId: string | null; leadId: string | null }> {
  const tail = phone.slice(-8);
  const candidates = await prisma.lead.findMany({
    where: { organizationId, deletedAt: null, phone: { contains: tail } },
    orderBy: { createdAt: "desc" },
    select: { id: true, phone: true, contactId: true },
    take: 20,
  });
  const lead = candidates.find((candidate) => normalizePhone(candidate.phone) === phone);
  if (lead) return { contactId: lead.contactId, leadId: lead.id };
  const contacts = await prisma.contact.findMany({
    where: { organizationId, deletedAt: null, OR: [{ mobile: { contains: tail } }, { phone: { contains: tail } }] },
    select: { id: true, mobile: true, phone: true },
    take: 20,
  });
  const contact = contacts.find((candidate) => normalizePhone(candidate.mobile) === phone || normalizePhone(candidate.phone) === phone);
  if (contact) {
    const latest = await prisma.lead.findFirst({ where: { organizationId, contactId: contact.id, deletedAt: null }, orderBy: { createdAt: "desc" }, select: { id: true } });
    return { contactId: contact.id, leadId: latest?.id ?? null };
  }
  const parts = (profileName ?? "").trim().split(/\s+/).filter(Boolean);
  const lastName = parts.length > 1 ? parts.pop()! : parts[0] || "WhatsApp-Kontakt";
  const firstName = parts.length >= 1 && parts.join(" ") !== lastName ? parts.join(" ") : "WhatsApp";
  const ctx = await setterSystemContext(organizationId);
  const created = await createContact(ctx, { firstName, lastName, mobile: phone, source: "WhatsApp" });
  return { contactId: created.id, leadId: null };
}

export async function processInboundMessage(input: InboundInput): Promise<"stored" | "duplicate"> {
  const phone = normalizePhone(`+${input.from.replace(/\D/g, "")}`) ?? `+${input.from.replace(/\D/g, "")}`;
  const setter = await resolveSetter(input.organizationId);
  const openKey = openKeyFor(input.organizationId, phone);

  let conversation = await prisma.waConversation.findUnique({ where: { openKey } });
  if (!conversation) {
    const { contactId, leadId } = await findOrCreateContact(input.organizationId, phone, input.profileName);
    const aiActive = Boolean(setter?.active && setter.definition.triggers.sources.includes("inbound_whatsapp"));
    const firstPhase = setter ? activePhases(setter.definition)[0]?.key : undefined;
    try {
      conversation = await prisma.waConversation.create({
        data: {
          organizationId: input.organizationId,
          leadId,
          contactId,
          phone,
          openKey,
          connectionId: input.connectionId,
          setterVersionNo: setter?.versionNo ?? null,
          aiState: aiActive ? "ACTIVE" : "PAUSED",
          handoverReason: aiActive ? null : "Eingehende Nachricht – Setter für diese Quelle nicht aktiv",
          phase: firstPhase ?? null,
          phaseHistory: firstPhase ? [{ phase: firstPhase, at: new Date().toISOString() }] : [],
          source: "inbound_whatsapp",
        },
      });
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")) throw error;
      conversation = await prisma.waConversation.findUniqueOrThrow({ where: { openKey } });
    }
  }

  const conversationId = conversation.id;
  const stored = await prisma.$transaction(async (tx) => {
    await lockConversation(tx, conversationId);
    try {
      await tx.waMessage.create({
        data: {
          organizationId: input.organizationId,
          conversationId,
          direction: "IN",
          author: "lead",
          body: input.text.slice(0, 4096),
          kind: input.media ? "media" : "text",
          purpose: "inbound",
          status: "DELIVERED",
          externalMessageId: input.externalMessageId,
          sentAt: input.sentAt,
          deliveredAt: input.sentAt,
        },
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") return false;
      throw error;
    }
    const current = await tx.waConversation.findUniqueOrThrow({ where: { id: conversationId } });
    const lastInboundAt = !current.lastInboundAt || current.lastInboundAt < input.sentAt ? input.sentAt : current.lastInboundAt;
    await tx.waConversation.update({
      where: { id: conversationId },
      data: {
        lastInboundAt,
        lastMessageAt: new Date(),
        lastMessagePreview: input.text.slice(0, 160),
        unreadCount: { increment: 1 },
        awaitingReplySince: null,
        followupStep: 0,
      },
    });
    return true;
  });
  if (!stored) return "duplicate";

  await cancelFollowups(conversationId, "replied");
  const fresh = await prisma.waConversation.findUniqueOrThrow({ where: { id: conversationId } });
  if (fresh.leadId) {
    await prisma.lead.update({ where: { id: fresh.leadId }, data: { lastCustomerResponseAt: input.sentAt } }).catch(() => undefined);
    await advanceLeadStatus(await setterSystemContext(input.organizationId), fresh.leadId, "contacted").catch(() => false);
  }

  if (fresh.optOutAt || fresh.aiState === "STOPPED") return "stored";
  if (!input.media && detectOptOut(input.text)) {
    await executeOptOut(conversationId);
    return "stored";
  }
  if (fresh.aiState === "ACTIVE" && input.media) {
    await handover(conversationId, "Medien-Nachricht – bitte persönlich prüfen", {
      message: handoverText(setter?.definition.identity.address ?? "du"),
      basedOnInboundAt: input.sentAt.toISOString(),
    });
    return "stored";
  }
  if (fresh.aiState !== "ACTIVE") {
    const lead = fresh.leadId ? await prisma.lead.findUnique({ where: { id: fresh.leadId }, select: { ownerId: true, firstName: true, lastName: true } }) : null;
    const ctx = await setterSystemContext(input.organizationId);
    const recipients = await conversationRecipients(input.organizationId, {
      humanOwnerId: fresh.humanOwnerId,
      leadOwnerId: lead?.ownerId,
      staffUserId: setter?.definition.booking.staffUserId,
    });
    const name = [lead?.firstName, lead?.lastName].filter(Boolean).join(" ") || fresh.phone;
    await notifyUsers(ctx, recipients, {
      type: "SETTER_INBOUND",
      title: `Neue WhatsApp-Nachricht: ${name}`,
      body: input.text.slice(0, 140),
      link: `/leads/setter?c=${conversationId}`,
      entityType: "Lead",
      entityId: fresh.leadId ?? undefined,
    });
    return "stored";
  }
  // Mehrere schnell aufeinanderfolgende Nachrichten ergeben eine Antwort.
  await enqueue("setter.reply", { conversationId }, {
    runAt: new Date(Date.now() + 3_000),
    singletonKey: `wa-reply:${conversationId}`,
    maxAttempts: 3,
    priority: 5,
    organizationId: input.organizationId,
  });
  logInfo("setter.inbound", { conversationId });
  return "stored";
}

/* ── Testmodus: eingehende Nachricht simulieren ───────────────────────── */

export async function sandboxInbound(ctx: ActorContext, input: { conversationId?: string; phone?: string; text: string; name?: string }) {
  assertPermission(ctx, "setter.manage");
  const text = z.string().trim().min(1).max(4096).parse(input.text);
  let phone: string | null;
  let connectionId: string;
  if (input.conversationId) {
    const conversation = assertFound(
      await prisma.waConversation.findFirst({ where: { id: input.conversationId, ...scope(ctx) } }),
      "Das Gespräch wurde nicht gefunden.",
    );
    phone = conversation.phone;
    connectionId = conversation.connectionId ?? "";
  } else {
    phone = normalizePhone(input.phone);
    if (!phone) throw ValidationError("Bitte eine gültige Rufnummer angeben.");
    connectionId = "";
  }
  const connection = await prisma.waConnection.findFirst({
    where: { ...scope(ctx), mode: "SANDBOX", status: "CONNECTED", ...(connectionId ? { id: connectionId } : {}) },
  });
  if (!connection) throw ValidationError("Test-Nachrichten gehen nur über eine Testverbindung.");
  await processInboundMessage({
    organizationId: ctx.organizationId,
    connectionId: connection.id,
    externalMessageId: `wamid.sandbox.in.${randomUUID()}`,
    from: phone.replace(/\D/g, ""),
    profileName: input.name ?? null,
    text,
    media: false,
    sentAt: new Date(),
  });
  logWarn("setter.sandbox_inbound", { organizationId: ctx.organizationId });
  const conversation = await prisma.waConversation.findUnique({ where: { openKey: openKeyFor(ctx.organizationId, phone) } });
  return { conversationId: conversation?.id ?? null };
}
