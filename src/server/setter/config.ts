import "server-only";
import { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/db";
import { assertPermission, can, type ActorContext } from "@/lib/context";
import { writeAudit } from "@/lib/audit";
import { Conflict, ValidationError } from "@/lib/api/errors";
import {
  checkDefinition,
  defaultDefinition,
  definitionSchema,
  parseDefinition,
  type DefinitionCheck,
  type SetterDefinition,
} from "@/lib/setter/definition";
import { AI_PURPOSES } from "@/lib/setter/codes";
import { adapterReady, resolveConnection } from "./whatsapp/adapter";

/**
 * Setter-Konfiguration: Entwurf → Freigabe (unveränderliche Version) →
 * Aktivierung (Leitfaden §4.3). Gespräche nutzen nur die freigegebene Version.
 *
 * Das CRM kennt keine Kampagnen; es gibt einen Setter je Arbeitsbereich
 * (siehe docs/whatsapp-setter/UMSETZUNG.md).
 */

export const GLOBAL_STOP_FLAG = "setter_global_stop";

async function organizationName(organizationId: string): Promise<string> {
  const organization = await prisma.organization.findUnique({ where: { id: organizationId }, select: { name: true } });
  return organization?.name ?? "unserem Unternehmen";
}

/** Konfiguration lesen, beim ersten Mal mit Standardwerten anlegen. */
export async function ensureSetterConfig(organizationId: string) {
  const existing = await prisma.setterConfig.findUnique({ where: { organizationId } });
  if (existing) return existing;
  try {
    return await prisma.setterConfig.create({
      data: { organizationId, draft: defaultDefinition(await organizationName(organizationId)) as unknown as Prisma.InputJsonValue },
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      return prisma.setterConfig.findUniqueOrThrow({ where: { organizationId } });
    }
    throw error;
  }
}

export type ResolvedSetter = {
  configId: string;
  status: "DRAFT" | "ACTIVE" | "PAUSED";
  /** Läuft: aktiv und mit freigegebener Version. */
  active: boolean;
  definition: SetterDefinition;
  versionNo: number | null;
  company: string;
};

/** Der Setter, wie er in echten Gesprächen gilt — immer die freigegebene Version. */
export async function resolveSetter(organizationId: string): Promise<ResolvedSetter | null> {
  const config = await prisma.setterConfig.findUnique({ where: { organizationId } });
  if (!config) return null;
  const company = await organizationName(organizationId);
  const version = config.publishedVersionNo
    ? await prisma.setterConfigVersion.findUnique({
        where: { setterConfigId_versionNo: { setterConfigId: config.id, versionNo: config.publishedVersionNo } },
      })
    : null;
  return {
    configId: config.id,
    status: config.status,
    active: config.status === "ACTIVE" && Boolean(version),
    definition: parseDefinition(version?.definition ?? config.draft, company),
    versionNo: version?.versionNo ?? null,
    company,
  };
}

/** Not-Aus für den ganzen Betrieb: Umgebungsvariable oder Schalter in der Datenbank. */
export async function globalStopActive(): Promise<boolean> {
  if (process.env.SETTER_GLOBAL_STOP === "1") return true;
  const flag = await prisma.platformFlag.findUnique({ where: { key: GLOBAL_STOP_FLAG }, select: { enabled: true } });
  return Boolean(flag?.enabled);
}

async function checkContext(organizationId: string) {
  const [templates, calendars] = await Promise.all([
    prisma.waTemplate.findMany({ where: { organizationId }, select: { id: true, status: true, name: true } }),
    prisma.calendarConnection.findMany({ where: { organizationId, status: "CONNECTED" }, select: { id: true } }),
  ]);
  return {
    templates,
    calendarConnected: (connectionId: string | null) => Boolean(connectionId && calendars.some((calendar) => calendar.id === connectionId)),
  };
}

export async function checkSetterDefinition(organizationId: string, definition: SetterDefinition): Promise<DefinitionCheck> {
  return checkDefinition(definition, await checkContext(organizationId));
}

export async function getSetterOverview(ctx: ActorContext) {
  assertPermission(ctx, "setter.read");
  const config = await ensureSetterConfig(ctx.organizationId);
  const company = await organizationName(ctx.organizationId);
  const draft = parseDefinition(config.draft, company);
  const [versions, connection, check, globalStop, published, approvedTemplates, consentLeads, simulations] = await Promise.all([
    prisma.setterConfigVersion.findMany({
      where: { setterConfigId: config.id },
      orderBy: { versionNo: "desc" },
      take: 20,
      select: { versionNo: true, createdAt: true, publishedById: true },
    }),
    resolveConnection(ctx.organizationId),
    checkSetterDefinition(ctx.organizationId, draft),
    globalStopActive(),
    config.publishedVersionNo !== null
      ? prisma.setterConfigVersion.findUnique({
          where: { setterConfigId_versionNo: { setterConfigId: config.id, versionNo: config.publishedVersionNo } },
          select: { definition: true },
        })
      : null,
    prisma.waTemplate.findMany({ where: { organizationId: ctx.organizationId, status: "APPROVED" }, select: { id: true } }),
    prisma.lead.count({ where: { organizationId: ctx.organizationId, deletedAt: null, whatsappConsentAt: { not: null } } }),
    prisma.setterSimulationRun.findMany({ where: { organizationId: ctx.organizationId }, select: { transcript: true }, orderBy: { createdAt: "desc" }, take: 20 }),
  ]);
  const publishedDefinition = published ? parseDefinition(published.definition, company) : null;
  const firstTemplateApproved = approvedTemplates.some((template) => template.id === (publishedDefinition ?? draft).firstMessage.templateId);
  const simulated = simulations.some((run) => Array.isArray(run.transcript) && (run.transcript as { role?: string }[]).some((entry) => entry?.role === "lead"));
  const readiness = [
    {
      key: "connection",
      label: "Offizielle WhatsApp-Verbindung",
      done: Boolean(connection && connection.mode === "LIVE" && adapterReady(connection)),
      hint: !connection
        ? "Noch keine Verbindung — unter Einstellungen → Integrationen → WhatsApp verbinden."
        : connection.mode === "SANDBOX"
          ? "Nur Testverbindung: Nachrichten werden nicht zugestellt."
          : adapterReady(connection)
            ? null
            : "Verbunden, aber noch nicht sendebereit (Zugangsdaten oder App-Geheimnis fehlen).",
    },
    { key: "opt_in", label: "Opt-in-Erfassung", done: consentLeads > 0, hint: consentLeads > 0 ? `${consentLeads} Leads mit WhatsApp-Einwilligung` : "Noch kein Lead mit WhatsApp-Einwilligung — Formularfeld oder Lead-Formular ergänzen." },
    { key: "template", label: "Genehmigte Vorlage", done: approvedTemplates.length > 0, hint: approvedTemplates.length ? null : "Vorlage anlegen und bei Meta einreichen." },
    { key: "first_message", label: "Erstnachricht festgelegt", done: firstTemplateApproved, hint: firstTemplateApproved ? null : "Unter „Abläufe“ eine genehmigte Vorlage als Erstnachricht wählen und freigeben." },
    { key: "published", label: "Vorgaben freigegeben", done: config.publishedVersionNo !== null, hint: config.publishedVersionNo !== null ? null : "Entwurf prüfen und freigeben." },
    { key: "simulated", label: "Simulation getestet", done: simulated, hint: simulated ? null : "Unter „Simulation & Training“ mindestens ein Gespräch durchspielen." },
    { key: "active", label: "Versand aktiv", done: config.status === "ACTIVE" && !globalStop, hint: globalStop ? "Not-Aus des Betreibers ist aktiv." : config.status === "ACTIVE" ? null : "Nach der Freigabe aktivieren." },
  ];
  const unpublishedChanges = !publishedDefinition || JSON.stringify(publishedDefinition) !== JSON.stringify(draft);
  return {
    status: config.status,
    revision: config.revision,
    publishedVersionNo: config.publishedVersionNo,
    draft,
    check,
    versions: versions.map((version) => ({ ...version, createdAt: version.createdAt.toISOString() })),
    connection: connection
      ? {
          id: connection.id,
          mode: connection.mode,
          label: connection.label,
          displayPhoneNumber: connection.displayPhoneNumber,
          ready: adapterReady(connection),
        }
      : null,
    globalStop,
    company,
    readiness,
    unpublishedChanges,
    canManage: can(ctx, "setter.manage"),
  };
}

export async function saveSetterDraft(ctx: ActorContext, input: { definition: unknown; expectedRevision: number }) {
  assertPermission(ctx, "setter.manage");
  const config = await ensureSetterConfig(ctx.organizationId);
  const parsed = definitionSchema.safeParse(input.definition);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw ValidationError(`Ungültige Angabe bei „${issue.path.join(".")}“: ${issue.message}`);
  }
  const updated = await prisma.setterConfig.updateMany({
    where: { id: config.id, revision: input.expectedRevision },
    data: {
      draft: parsed.data as unknown as Prisma.InputJsonValue,
      revision: { increment: 1 },
      updatedById: ctx.userId,
    },
  });
  if (updated.count === 0) throw Conflict("Der Setter wurde inzwischen von jemand anderem geändert. Bitte die Seite neu laden.");
  await writeAudit(ctx, { action: "setter.draft_saved", entityType: "SetterConfig", entityId: config.id });
  return getSetterOverview(ctx);
}

export async function publishSetter(ctx: ActorContext) {
  assertPermission(ctx, "setter.manage");
  const config = await ensureSetterConfig(ctx.organizationId);
  const definition = parseDefinition(config.draft, await organizationName(ctx.organizationId));
  const check = await checkSetterDefinition(ctx.organizationId, definition);
  if (check.errors.length) throw ValidationError(`Freigabe nicht möglich: ${check.errors.join(" ")}`, { errors: check.errors });
  const latest = await prisma.setterConfigVersion.findFirst({ where: { setterConfigId: config.id }, orderBy: { versionNo: "desc" } });
  const versionNo = (latest?.versionNo ?? 0) + 1;
  await prisma.$transaction([
    prisma.setterConfigVersion.create({
      data: { setterConfigId: config.id, versionNo, definition: definition as unknown as Prisma.InputJsonValue, publishedById: ctx.userId },
    }),
    prisma.setterConfig.update({ where: { id: config.id }, data: { publishedVersionNo: versionNo } }),
  ]);
  await writeAudit(ctx, { action: "setter.published", entityType: "SetterConfig", entityId: config.id, after: { versionNo } });
  return getSetterOverview(ctx);
}

export async function activateSetter(ctx: ActorContext) {
  assertPermission(ctx, "setter.manage");
  const resolved = await resolveSetter(ctx.organizationId);
  if (!resolved || resolved.versionNo === null) throw ValidationError("Erst eine Version freigeben, dann aktivieren.");
  const check = await checkSetterDefinition(ctx.organizationId, resolved.definition);
  if (check.errors.length) {
    throw ValidationError(`Die freigegebene Version hat Fehler: ${check.errors.join(" ")} Bitte korrigieren und neu freigeben.`, {
      errors: check.errors,
    });
  }
  const connection = await resolveConnection(ctx.organizationId);
  if (!connection) throw ValidationError("Es ist keine WhatsApp-Rufnummer verbunden (auch keine Testverbindung).");
  if (!adapterReady(connection)) throw ValidationError("Die WhatsApp-Verbindung ist nicht einsatzbereit (Zugangsdaten oder App-Geheimnis fehlen).");
  await prisma.setterConfig.update({ where: { id: resolved.configId }, data: { status: "ACTIVE" } });
  await writeAudit(ctx, { action: "setter.activated", entityType: "SetterConfig", entityId: resolved.configId, after: { versionNo: resolved.versionNo } });
  return getSetterOverview(ctx);
}

/** Pausieren storniert alle geplanten KI-Nachrichten — sie werden nie nachgesendet. */
export async function pauseSetter(ctx: ActorContext) {
  assertPermission(ctx, "setter.manage");
  const config = await ensureSetterConfig(ctx.organizationId);
  await prisma.setterConfig.update({ where: { id: config.id }, data: { status: "PAUSED" } });
  const cancelled = await prisma.waMessage.updateMany({
    where: { organizationId: ctx.organizationId, status: "QUEUED", purpose: { in: [...AI_PURPOSES] }, isSimulation: false },
    data: { status: "CANCELLED", blockReason: "setter_inactive" },
  });
  await writeAudit(ctx, { action: "setter.paused", entityType: "SetterConfig", entityId: config.id, after: { cancelled: cancelled.count } });
  return getSetterOverview(ctx);
}

/** Eine alte Version in den Entwurf laden — wirkt erst nach erneuter Freigabe. */
export async function restoreSetterVersion(ctx: ActorContext, versionNo: number) {
  assertPermission(ctx, "setter.manage");
  const config = await ensureSetterConfig(ctx.organizationId);
  const version = await prisma.setterConfigVersion.findUnique({
    where: { setterConfigId_versionNo: { setterConfigId: config.id, versionNo } },
  });
  if (!version) throw ValidationError("Diese Version gibt es nicht.");
  await prisma.setterConfig.update({
    where: { id: config.id },
    data: { draft: version.definition as Prisma.InputJsonValue, revision: { increment: 1 }, updatedById: ctx.userId },
  });
  await writeAudit(ctx, { action: "setter.version_restored", entityType: "SetterConfig", entityId: config.id, after: { versionNo } });
  return getSetterOverview(ctx);
}
