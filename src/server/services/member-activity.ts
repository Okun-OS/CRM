import "server-only";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { assertPermission, type ActorContext } from "@/lib/context";
import { assertFound, scope } from "@/lib/tenant";
import type { ActivityType } from "@/generated/prisma/enums";

/**
 * Was eine Person im CRM getan hat — für die Administration.
 *
 * Zwei Quellen, zeitlich zusammengeführt:
 * - das Audit-Log (angelegt, geändert, gelöscht, angemeldet, Einstellungen …),
 * - erfasste Aktivitäten (Anrufe, E-Mails, WhatsApp, von Hand erfasste
 *   Termine/Notizen). Notizen und Termine, die über ihre eigenen Masken
 *   entstehen, stehen schon im Audit-Log und werden hier nicht doppelt gezählt.
 *
 * Seitenweise rückwärts in der Zeit („Mehr laden“) über einen Zeitstempel.
 */

export const memberActivityQuerySchema = z.object({
  /** Nur Einträge vor diesem Zeitpunkt (für „Mehr laden“). */
  before: z.coerce.date().optional(),
  /** Nur die letzten N Tage; ohne Angabe alles. */
  days: z.coerce.number().int().min(1).max(3650).optional(),
  limit: z.coerce.number().int().min(10).max(100).default(50),
});

export type MemberActivityEntry =
  | {
      kind: "audit";
      id: string;
      at: string;
      action: string;
      entityType: string;
      entityId: string | null;
      /** Name des Datensatzes (Lead, Kontakt, Deal …), soweit auffindbar. */
      subject: string | null;
      origin: string | null;
      before: unknown;
      after: unknown;
      ip: string | null;
    }
  | {
      kind: "activity";
      id: string;
      at: string;
      type: ActivityType;
      subject: string | null;
      direction: string | null;
      outcome: string | null;
      durationMinutes: number | null;
      record: { type: "lead" | "contact" | "deal" | "company"; id: string; name: string } | null;
    };

const SUMMARY_DAYS = 30;

function personName(person: { firstName: string | null; lastName: string | null } | null): string {
  return [person?.firstName, person?.lastName].filter(Boolean).join(" ") || "ohne Namen";
}

export async function listMemberActivity(ctx: ActorContext, membershipId: string, input: z.input<typeof memberActivityQuerySchema>) {
  assertPermission(ctx, "audit.read");
  const query = memberActivityQuerySchema.parse(input);
  const member = assertFound(
    await prisma.membership.findFirst({
      where: { id: membershipId, ...scope(ctx) },
      select: { userId: true, user: { select: { name: true, lastLoginAt: true } } },
    }),
    "Das Mitglied wurde nicht gefunden.",
  );

  const since = query.days ? new Date(Date.now() - query.days * 86_400_000) : undefined;
  const window = { ...(query.before ? { lt: query.before } : {}), ...(since ? { gte: since } : {}) };
  const hasWindow = Object.keys(window).length > 0;

  const [audits, activities] = await Promise.all([
    prisma.auditLog.findMany({
      where: { ...scope(ctx), actorId: member.userId, ...(hasWindow ? { createdAt: window } : {}) },
      orderBy: { createdAt: "desc" },
      take: query.limit,
    }),
    prisma.activity.findMany({
      where: {
        ...scope(ctx),
        actorId: member.userId,
        source: "MANUAL",
        noteId: null,
        meetingId: null,
        ...(hasWindow ? { createdAt: window } : {}),
      },
      orderBy: { createdAt: "desc" },
      take: query.limit,
      include: {
        lead: { select: { id: true, firstName: true, lastName: true, companyName: true } },
        contact: { select: { id: true, firstName: true, lastName: true } },
        deal: { select: { id: true, name: true } },
        company: { select: { id: true, name: true } },
      },
    }),
  ]);

  const names = await recordNames(ctx, audits);
  const entries: MemberActivityEntry[] = [
    ...audits.map(
      (row): MemberActivityEntry => ({
        kind: "audit",
        id: row.id,
        at: row.createdAt.toISOString(),
        action: row.action,
        entityType: row.entityType,
        entityId: row.entityId,
        subject: (row.entityId && names.get(`${row.entityType.toLowerCase()}:${row.entityId}`)) || subjectFrom(row.before, row.after),
        origin: row.origin,
        before: row.before,
        after: row.after,
        ip: row.ip,
      }),
    ),
    ...activities.map(
      (row): MemberActivityEntry => ({
        kind: "activity",
        id: row.id,
        at: row.createdAt.toISOString(),
        type: row.type,
        subject: row.subject,
        direction: row.direction,
        outcome: row.outcome,
        durationMinutes: row.durationMinutes,
        record: row.deal
          ? { type: "deal", id: row.deal.id, name: row.deal.name }
          : row.lead
            ? { type: "lead", id: row.lead.id, name: personName(row.lead) === "ohne Namen" ? (row.lead.companyName ?? "ohne Namen") : personName(row.lead) }
            : row.contact
              ? { type: "contact", id: row.contact.id, name: personName(row.contact) }
              : row.company
                ? { type: "company", id: row.company.id, name: row.company.name }
                : null,
      }),
    ),
  ].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));

  const items = entries.slice(0, query.limit);
  // Weitere Einträge gibt es, wenn eine Quelle ihr Limit ausgeschöpft hat
  // oder beim Zusammenführen etwas übrig blieb.
  const more = entries.length > query.limit || audits.length === query.limit || activities.length === query.limit;

  return {
    member: { name: member.user.name, lastLoginAt: member.user.lastLoginAt?.toISOString() ?? null },
    items,
    nextBefore: more && items.length > 0 ? items[items.length - 1].at : null,
    summary: query.before ? null : await summaryFor(ctx, member.userId),
  };
}

/** Ein Name aus dem Protokolleintrag selbst (z. B. beim Löschen, wenn es den Datensatz nicht mehr gibt). */
function subjectFrom(before: unknown, after: unknown): string | null {
  for (const value of [after, before]) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const record = value as Record<string, unknown>;
    for (const key of ["name", "title", "subject", "page", "email"]) {
      if (typeof record[key] === "string" && record[key]) return String(record[key]).slice(0, 120);
    }
  }
  return null;
}

/**
 * Aktuelle Namen der betroffenen Datensätze, je Typ in einer Abfrage — auch
 * gelöschte, damit der Verlauf lesbar bleibt.
 */
async function recordNames(ctx: ActorContext, rows: { entityType: string; entityId: string | null }[]): Promise<Map<string, string>> {
  const ids = (type: string) =>
    Array.from(new Set(rows.filter((row) => row.entityType.toLowerCase() === type && row.entityId).map((row) => row.entityId!)));
  const where = (list: string[]) => ({ id: { in: list }, ...scope(ctx) });
  const [leads, contacts, deals, companies, tasks, meetings, memberships] = await Promise.all([
    ids("lead").length ? prisma.lead.findMany({ where: where(ids("lead")), select: { id: true, firstName: true, lastName: true, companyName: true } }) : [],
    ids("contact").length ? prisma.contact.findMany({ where: where(ids("contact")), select: { id: true, firstName: true, lastName: true } }) : [],
    ids("deal").length ? prisma.deal.findMany({ where: where(ids("deal")), select: { id: true, name: true } }) : [],
    ids("company").length ? prisma.company.findMany({ where: where(ids("company")), select: { id: true, name: true } }) : [],
    ids("task").length ? prisma.task.findMany({ where: where(ids("task")), select: { id: true, title: true } }) : [],
    ids("meeting").length ? prisma.meeting.findMany({ where: where(ids("meeting")), select: { id: true, title: true } }) : [],
    ids("membership").length
      ? prisma.membership.findMany({ where: where(ids("membership")), select: { id: true, user: { select: { name: true } } } })
      : [],
  ]);
  const names = new Map<string, string>();
  for (const lead of leads) {
    const name = personName(lead);
    names.set(`lead:${lead.id}`, name === "ohne Namen" ? (lead.companyName ?? name) : name);
  }
  for (const contact of contacts) names.set(`contact:${contact.id}`, personName(contact));
  for (const deal of deals) names.set(`deal:${deal.id}`, deal.name);
  for (const company of companies) names.set(`company:${company.id}`, company.name);
  for (const task of tasks) names.set(`task:${task.id}`, task.title);
  for (const meeting of meetings) names.set(`meeting:${meeting.id}`, meeting.title);
  for (const membership of memberships) names.set(`membership:${membership.id}`, membership.user.name);
  return names;
}

/** Zahlen der letzten 30 Tage — ein schneller Überblick oben im Verlauf. */
async function summaryFor(ctx: ActorContext, userId: string) {
  const since = new Date(Date.now() - SUMMARY_DAYS * 86_400_000);
  const [actions, activities] = await Promise.all([
    prisma.auditLog.groupBy({
      by: ["action"],
      where: { ...scope(ctx), actorId: userId, createdAt: { gte: since } },
      _count: { _all: true },
    }),
    prisma.activity.groupBy({
      by: ["type"],
      where: { ...scope(ctx), actorId: userId, source: "MANUAL", noteId: null, meetingId: null, createdAt: { gte: since } },
      _count: { _all: true },
    }),
  ]);
  const count = (test: (action: string) => boolean) =>
    actions.filter((row) => test(row.action)).reduce((sum, row) => sum + row._count._all, 0);
  const activity = (type: ActivityType) => activities.find((row) => row.type === type)?._count._all ?? 0;
  return {
    days: SUMMARY_DAYS,
    logins: count((action) => action === "auth.login"),
    created: count((action) => action.endsWith(".created") || action === "lead.converted"),
    changed: count((action) => /\.(updated|status_changed|stage_changed|merged)$/.test(action)),
    deleted: count((action) => /\.(deleted|purged)$/.test(action)),
    tasksCompleted: count((action) => action === "task.completed"),
    calls: activity("CALL"),
    emails: activity("EMAIL"),
  };
}
