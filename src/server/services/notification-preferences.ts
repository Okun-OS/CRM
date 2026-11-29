import "server-only";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { assertPermission, type ActorContext } from "@/lib/context";
import { assertFound, scope } from "@/lib/tenant";
import { writeAudit } from "@/lib/audit";
import { roleHasPermission } from "@/lib/rbac";
import {
  NOTIFICATION_EVENT_KEYS,
  NOTIFICATION_EVENTS,
  notificationEvent,
  type NotificationChannels,
  type NotificationEventKey,
} from "@/lib/notification-events";
import type { Role } from "@/generated/prisma/enums";

/**
 * Benachrichtigungs-Einstellungen je Person und Arbeitsbereich: Glocke, Push
 * und (bei Meta-Leads) E-Mail.
 *
 * Gespeichert wird nur, was jemand ausdrücklich eingestellt hat; alles andere
 * folgt den Voreinstellungen in `notification-events.ts`. So bekommen neue
 * Ereignisse für alle sinnvolle Werte, ohne dass jemand nachpflegen muss.
 */

function available(role: Role, key: NotificationEventKey): boolean {
  const permission = notificationEvent(key)?.permission;
  return !permission || roleHasPermission(role, permission);
}

/** Kanäle für eine Person; mehrere Ereignisse werden zusammengefasst (oder). */
export async function channelsFor(
  organizationId: string,
  userId: string,
  events: NotificationEventKey | NotificationEventKey[],
): Promise<NotificationChannels> {
  const keys = Array.isArray(events) ? events : [events];
  const membership = await prisma.membership.findFirst({
    where: { organizationId, userId, status: "ACTIVE" },
    select: { role: true },
  });
  if (!membership) return { inApp: false, push: false, email: false };
  const stored = await prisma.notificationPreference.findMany({
    where: { organizationId, userId, event: { in: keys } },
    select: { event: true, inApp: true, push: true, email: true },
  });
  const result: NotificationChannels = { inApp: false, push: false, email: false };
  for (const key of keys) {
    if (!available(membership.role, key)) continue;
    const channels = stored.find((row) => row.event === key) ?? notificationEvent(key)?.defaults;
    if (!channels) continue;
    result.inApp ||= channels.inApp;
    result.push ||= channels.push;
    result.email ||= channels.email && Boolean(notificationEvent(key)?.email);
  }
  return result;
}

/**
 * Wer ein Ereignis ausdrücklich abonniert hat (z. B. „Jeder neue Meta-Lead“).
 * Nur für Ereignisse, die von Haus aus aus sind — sonst wäre jeder dabei.
 */
export async function watchersOf(
  organizationId: string,
  event: NotificationEventKey,
  channel?: "email",
): Promise<{ userId: string; email: string; name: string }[]> {
  const rows = await prisma.notificationPreference.findMany({
    where: { organizationId, event, ...(channel === "email" ? { email: true } : { OR: [{ inApp: true }, { push: true }] }) },
    select: { userId: true },
  });
  if (rows.length === 0) return [];
  const members = await prisma.membership.findMany({
    where: { organizationId, status: "ACTIVE", userId: { in: rows.map((row) => row.userId) }, user: { deletedAt: null } },
    select: { userId: true, role: true, user: { select: { email: true, name: true } } },
  });
  return members
    .filter((member) => available(member.role, event))
    .map((member) => ({ userId: member.userId, email: member.user.email, name: member.user.name }));
}

/**
 * Wer bei einem neuen Meta-Lead eine E-Mail bekommt, laut Benutzer-
 * Einstellungen: die verantwortliche Person, wenn sie „Neuer eigener
 * Meta-Lead“ per E-Mail will, und alle mit „Jeder neue Meta-Lead“ per E-Mail.
 * Kommt zur Empfängerliste der Facebook-Seite dazu.
 */
export async function metaLeadEmailRecipients(organizationId: string, ownerId: string | null): Promise<string[]> {
  const recipients = (await watchersOf(organizationId, "META_LEAD_ALL", "email")).map((watcher) => watcher.email);
  if (ownerId && (await channelsFor(organizationId, ownerId, "META_LEAD_OWN")).email) {
    const owner = await prisma.user.findFirst({ where: { id: ownerId, deletedAt: null }, select: { email: true } });
    if (owner) recipients.push(owner.email);
  }
  return Array.from(new Set(recipients.map((address) => address.toLowerCase())));
}

/** Alle Ereignisse mit den Werten dieser Person — für die Oberfläche. */
async function settingsOf(organizationId: string, userId: string, role: Role) {
  const [stored, devices] = await Promise.all([
    prisma.notificationPreference.findMany({ where: { organizationId, userId }, select: { event: true, inApp: true, push: true, email: true } }),
    prisma.pushSubscription.findMany({
      where: { userId },
      orderBy: { createdAt: "asc" },
      select: { id: true, label: true, createdAt: true, lastUsedAt: true },
    }),
  ]);
  return {
    events: NOTIFICATION_EVENTS.filter((event) => available(role, event.key)).map((event) => {
      const own = stored.find((row) => row.event === event.key);
      return {
        key: event.key,
        group: event.group,
        label: event.label,
        description: event.description,
        inApp: own?.inApp ?? event.defaults.inApp,
        push: own?.push ?? event.defaults.push,
        email: event.email ? (own?.email ?? event.defaults.email) : false,
        emailAvailable: Boolean(event.email),
        isDefault: !own,
      };
    }),
    devices: devices.map((device) => ({
      id: device.id,
      label: device.label,
      createdAt: device.createdAt.toISOString(),
      lastUsedAt: device.lastUsedAt?.toISOString() ?? null,
    })),
  };
}

export const notificationSettingsSchema = z.object({
  events: z
    .array(
      z.object({
        key: z.enum(NOTIFICATION_EVENT_KEYS),
        inApp: z.boolean(),
        push: z.boolean(),
        email: z.boolean().optional(),
      }),
    )
    .max(NOTIFICATION_EVENT_KEYS.length),
});

async function save(organizationId: string, userId: string, role: Role, input: z.input<typeof notificationSettingsSchema>) {
  const data = notificationSettingsSchema.parse(input);
  const saved: { key: NotificationEventKey; inApp: boolean; push: boolean; email: boolean }[] = [];
  for (const entry of data.events) {
    if (!available(role, entry.key)) continue;
    const email = Boolean(notificationEvent(entry.key)?.email && entry.email);
    await prisma.notificationPreference.upsert({
      where: { organizationId_userId_event: { organizationId, userId, event: entry.key } },
      create: { organizationId, userId, event: entry.key, inApp: entry.inApp, push: entry.push, email },
      update: { inApp: entry.inApp, push: entry.push, email },
    });
    saved.push({ key: entry.key, inApp: entry.inApp, push: entry.push, email });
  }
  return saved;
}

/* ── Eigene Einstellungen ─────────────────────────────────────────────── */

export async function getMyNotificationSettings(ctx: ActorContext) {
  return settingsOf(ctx.organizationId, ctx.userId, ctx.role);
}

export async function updateMyNotificationSettings(ctx: ActorContext, input: z.input<typeof notificationSettingsSchema>) {
  await save(ctx.organizationId, ctx.userId, ctx.role, input);
  return settingsOf(ctx.organizationId, ctx.userId, ctx.role);
}

/* ── Einstellungen eines Mitglieds (Administration) ───────────────────── */

async function memberOf(ctx: ActorContext, membershipId: string) {
  return assertFound(
    await prisma.membership.findFirst({
      where: { id: membershipId, ...scope(ctx) },
      select: { id: true, userId: true, role: true, user: { select: { name: true, email: true } } },
    }),
    "Das Mitglied wurde nicht gefunden.",
  );
}

export async function getMemberNotificationSettings(ctx: ActorContext, membershipId: string) {
  assertPermission(ctx, "users.manage");
  const member = await memberOf(ctx, membershipId);
  return { member: { id: member.id, name: member.user.name, email: member.user.email }, ...(await settingsOf(ctx.organizationId, member.userId, member.role)) };
}

export async function updateMemberNotificationSettings(
  ctx: ActorContext,
  membershipId: string,
  input: z.input<typeof notificationSettingsSchema>,
) {
  assertPermission(ctx, "users.manage");
  const member = await memberOf(ctx, membershipId);
  const saved = await save(ctx.organizationId, member.userId, member.role, input);
  await writeAudit(ctx, {
    action: "user.notifications_updated",
    entityType: "Membership",
    entityId: member.id,
    after: Object.fromEntries(
      saved.map((entry) => [
        entry.key,
        [entry.inApp ? "Glocke" : null, entry.push ? "Push" : null, entry.email ? "E-Mail" : null].filter(Boolean).join(" + ") || "aus",
      ]),
    ),
  });
  return { member: { id: member.id, name: member.user.name, email: member.user.email }, ...(await settingsOf(ctx.organizationId, member.userId, member.role)) };
}
