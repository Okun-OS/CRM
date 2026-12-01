import "server-only";
import { prisma } from "@/lib/db";
import { normalizePhone } from "@/lib/setter/rules";
import type { SetterSource } from "@/lib/setter/definition";
import type { ActorContext } from "@/lib/context";
import { updateLead } from "@/server/services/leads";

/**
 * Was der Setter über einen Lead wissen muss: Rufnummer, Einwilligung,
 * Sperrliste, Quelle, künftiger Termin — und der Kontaktstopp nach Opt-out.
 */

type LeadLike = {
  id: string;
  organizationId: string;
  phone: string | null;
  contactId: string | null;
  source: string | null;
  whatsappConsentAt: Date | null;
};

export async function leadPhone(lead: LeadLike): Promise<string | null> {
  const own = normalizePhone(lead.phone);
  if (own) return own;
  if (!lead.contactId) return null;
  const contact = await prisma.contact.findUnique({ where: { id: lead.contactId }, select: { mobile: true, phone: true, deletedAt: true } });
  if (!contact || contact.deletedAt) return null;
  return normalizePhone(contact.mobile) ?? normalizePhone(contact.phone);
}

/**
 * WhatsApp-Opt-in (§5.1): Ein Widerruf am Kontakt schlägt alles; sonst reicht
 * die Einwilligung am Lead oder eine erteilte am Kontakt.
 */
export async function hasWhatsappOptIn(lead: LeadLike): Promise<boolean> {
  if (lead.contactId) {
    const consent = await prisma.contactConsent.findUnique({
      where: { contactId_channel: { contactId: lead.contactId, channel: "whatsapp" } },
      select: { status: true },
    });
    if (consent?.status === "revoked") return false;
    if (consent?.status === "granted") return true;
  }
  return Boolean(lead.whatsappConsentAt);
}

export async function isSuppressed(organizationId: string, phone: string): Promise<boolean> {
  const entry = await prisma.suppressionEntry.findUnique({
    where: { organizationId_scope_value: { organizationId, scope: "PHONE", value: phone } },
    select: { id: true },
  });
  return Boolean(entry);
}

/** Quelle eines Leads für die Auslöser (§7.1 Schritt 4). */
export function leadSource(source: string | null): SetterSource {
  const value = (source ?? "").toLowerCase();
  if (value.includes("meta") || value.includes("facebook") || value.includes("instagram")) return "meta";
  if (value.includes("google")) return "google";
  if (/(formular|landing|funnel|eingang|webhook|website|okun)/.test(value)) return "okun";
  return "crm";
}

/** Nächster bestätigter, künftiger Termin des Leads. */
export async function upcomingAppointment(organizationId: string, leadId: string | null, now = new Date()) {
  if (!leadId) return null;
  return prisma.meeting.findFirst({
    where: { organizationId, leadId, status: "SCHEDULED", deletedAt: null, startAt: { gt: now } },
    orderBy: { startAt: "asc" },
  });
}

/**
 * Kontaktstopp nach Opt-out: Lead(s) gestoppt, Rufnummer auf die Sperrliste,
 * Einwilligung widerrufen. Sofort wirksam, auch für spätere Leads.
 */
export async function applyContactStop(input: {
  organizationId: string;
  leadId: string | null;
  contactId: string | null;
  phone: string;
  reason: string;
}): Promise<void> {
  const now = new Date();
  if (input.leadId || input.contactId) {
    await prisma.lead.updateMany({
      where: {
        organizationId: input.organizationId,
        contactStoppedAt: null,
        OR: [...(input.leadId ? [{ id: input.leadId }] : []), ...(input.contactId ? [{ contactId: input.contactId }] : [])],
      },
      data: { contactStoppedAt: now },
    });
  }
  await prisma.suppressionEntry.upsert({
    where: { organizationId_scope_value: { organizationId: input.organizationId, scope: "PHONE", value: input.phone } },
    create: { organizationId: input.organizationId, scope: "PHONE", value: input.phone, reason: "UNSUBSCRIBED", note: input.reason },
    update: {},
  });
  if (input.contactId) {
    await prisma.contactConsent.upsert({
      where: { contactId_channel: { contactId: input.contactId, channel: "whatsapp" } },
      create: {
        organizationId: input.organizationId,
        contactId: input.contactId,
        channel: "whatsapp",
        status: "revoked",
        revokedAt: now,
        source: "whatsapp_opt_out",
        text: input.reason,
      },
      update: { status: "revoked", revokedAt: now, source: "whatsapp_opt_out" },
    });
  }
}

const STATUS_ORDER = ["new", "attempted", "contacted", "qualified"] as const;

/**
 * Lead-Status nur vorwärts bewegen (neu → Kontaktversuch → kontaktiert →
 * qualifiziert) und nur, wenn es den Status im Arbeitsbereich gibt.
 */
export async function advanceLeadStatus(ctx: ActorContext, leadId: string | null, target: (typeof STATUS_ORDER)[number]): Promise<boolean> {
  if (!leadId) return false;
  const organizationId = ctx.organizationId;
  const lead = await prisma.lead.findFirst({ where: { id: leadId, organizationId, deletedAt: null, convertedAt: null }, select: { status: true } });
  if (!lead) return false;
  const current = STATUS_ORDER.indexOf(lead.status as (typeof STATUS_ORDER)[number]);
  const wanted = STATUS_ORDER.indexOf(target);
  if (current < 0 || current >= wanted) return false;
  const exists = await prisma.leadStatusOption.findFirst({ where: { organizationId, key: target }, select: { id: true } });
  if (!exists) return false;
  // Über den Lead-Dienst: Zeitleiste, Workflows und Webhooks sehen die Änderung.
  await updateLead(ctx, leadId, { status: target });
  return true;
}
