import "server-only";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { assertPermission, type ActorContext } from "@/lib/context";
import { assertFound, scope } from "@/lib/tenant";
import { writeAudit } from "@/lib/audit";
import { Conflict, ValidationError } from "@/lib/api/errors";
import { TEMPLATE_EXAMPLES, templateVariables, toPositional, validateTemplate } from "@/lib/setter/rules";
import { TEMPLATE_PURPOSES, TEMPLATE_STATUS_LABELS } from "@/lib/setter/codes";
import { enqueue } from "@/server/jobs/queue";
import { setterSystemContext } from "./context";
import { notifyUsers, setterManagers } from "./notify";
import { adapterFor, adapterReady, mapTemplateStatus, resolveConnection } from "./whatsapp/adapter";

/**
 * WhatsApp-Vorlagen (Leitfaden §6): anlegen, prüfen, bei Meta einreichen,
 * Status abgleichen, genehmigte Vorlagen als neue Version bearbeiten.
 */

export const templateInput = z.object({
  baseName: z.string().trim().min(1).max(90),
  category: z.enum(["marketing", "utility", "authentication"]),
  purpose: z.enum(Object.keys(TEMPLATE_PURPOSES) as [string, ...string[]]),
  body: z.string().trim().min(1).max(1024),
  language: z.string().trim().min(2).max(10).default("de"),
});

function present(template: Awaited<ReturnType<typeof prisma.waTemplate.findFirstOrThrow>>) {
  return {
    id: template.id,
    name: template.name,
    baseName: template.baseName,
    version: template.version,
    language: template.language,
    category: template.category,
    purpose: template.purpose,
    body: template.body,
    variables: template.variables,
    status: template.status,
    statusLabel: TEMPLATE_STATUS_LABELS[template.status] ?? template.status,
    rejectionReason: template.rejectionReason,
    submittedAt: template.submittedAt?.toISOString() ?? null,
    syncedAt: template.syncedAt?.toISOString() ?? null,
    updatedAt: template.updatedAt.toISOString(),
  };
}

export async function listTemplates(ctx: ActorContext) {
  assertPermission(ctx, "setter.read");
  const templates = await prisma.waTemplate.findMany({ where: scope(ctx), orderBy: [{ baseName: "asc" }, { version: "desc" }] });
  return templates.map(present);
}

export async function createTemplate(ctx: ActorContext, input: z.input<typeof templateInput>) {
  assertPermission(ctx, "setter.manage");
  const data = templateInput.parse(input);
  const errors = validateTemplate({ name: data.baseName, body: data.body, purpose: data.purpose });
  if (errors.length) throw ValidationError(errors.join(" "), { errors });
  const existing = await prisma.waTemplate.findFirst({ where: { ...scope(ctx), baseName: data.baseName }, select: { id: true } });
  if (existing) throw Conflict(`Es gibt schon eine Vorlage „${data.baseName}“. Bitte diese bearbeiten oder einen anderen Namen wählen.`);
  const template = await prisma.waTemplate.create({
    data: {
      organizationId: ctx.organizationId,
      name: data.baseName,
      baseName: data.baseName,
      version: 1,
      language: data.language,
      category: data.category,
      purpose: data.purpose,
      body: data.body,
      variables: templateVariables(data.body),
      createdById: ctx.userId,
    },
  });
  await writeAudit(ctx, { action: "setter.template_created", entityType: "WaTemplate", entityId: template.id, after: { name: template.name } });
  return present(template);
}

/**
 * Entwurf oder abgelehnt → direkt ändern (wieder Entwurf). In Prüfung → nicht
 * änderbar. Genehmigt/pausiert/deaktiviert → neue Version <basis>_v<N> als
 * Entwurf; die bisherige bleibt in Gebrauch, bis umgestellt wird.
 */
export async function updateTemplate(ctx: ActorContext, id: string, input: { body: string; category?: string; purpose?: string }) {
  assertPermission(ctx, "setter.manage");
  const template = assertFound(await prisma.waTemplate.findFirst({ where: { id, ...scope(ctx) } }), "Die Vorlage wurde nicht gefunden.");
  const body = z.string().trim().min(1).max(1024).parse(input.body);
  const category = input.category ? templateInput.shape.category.parse(input.category) : template.category;
  const purpose = input.purpose ? templateInput.shape.purpose.parse(input.purpose) : template.purpose;

  if (template.status === "SUBMITTED") throw Conflict("Die Vorlage ist bei Meta in Prüfung und kann gerade nicht geändert werden.");
  if (template.status === "DRAFT" || template.status === "REJECTED") {
    const errors = validateTemplate({ name: template.name, body, purpose });
    if (errors.length) throw ValidationError(errors.join(" "), { errors });
    const updated = await prisma.waTemplate.update({
      where: { id: template.id },
      data: { body, category, purpose, variables: templateVariables(body), status: "DRAFT", rejectionReason: null, externalId: null },
    });
    return present(updated);
  }
  const family = await prisma.waTemplate.findMany({ where: { ...scope(ctx), baseName: template.baseName }, select: { version: true } });
  const version = Math.max(...family.map((entry) => entry.version)) + 1;
  const name = `${template.baseName}_v${version}`.slice(0, 100);
  const errors = validateTemplate({ name, body, purpose });
  if (errors.length) throw ValidationError(errors.join(" "), { errors });
  const created = await prisma.waTemplate.create({
    data: {
      organizationId: ctx.organizationId,
      name,
      baseName: template.baseName,
      version,
      language: template.language,
      category,
      purpose,
      body,
      variables: templateVariables(body),
      createdById: ctx.userId,
    },
  });
  await writeAudit(ctx, { action: "setter.template_versioned", entityType: "WaTemplate", entityId: created.id, after: { name } });
  return present(created);
}

export async function deleteTemplate(ctx: ActorContext, id: string) {
  assertPermission(ctx, "setter.manage");
  const template = assertFound(await prisma.waTemplate.findFirst({ where: { id, ...scope(ctx) } }), "Die Vorlage wurde nicht gefunden.");
  if (template.status !== "DRAFT" && template.status !== "REJECTED") {
    throw Conflict("Nur Entwürfe und abgelehnte Vorlagen lassen sich löschen.");
  }
  await prisma.waTemplate.delete({ where: { id: template.id } });
  await writeAudit(ctx, { action: "setter.template_deleted", entityType: "WaTemplate", entityId: template.id, before: { name: template.name } });
  return { ok: true };
}

/** Einreichen (nur Entwürfe, ausgelöst von einem Menschen). Die Einreichung selbst läuft als Job. */
export async function submitTemplate(ctx: ActorContext, id: string) {
  assertPermission(ctx, "setter.manage");
  const template = assertFound(await prisma.waTemplate.findFirst({ where: { id, ...scope(ctx) } }), "Die Vorlage wurde nicht gefunden.");
  if (template.status !== "DRAFT") throw Conflict("Nur Entwürfe können eingereicht werden.");
  const errors = validateTemplate({ name: template.name, body: template.body, purpose: template.purpose });
  if (errors.length) throw ValidationError(errors.join(" "), { errors });
  const connection = await resolveConnection(ctx.organizationId);
  if (!connection || !adapterReady(connection)) throw ValidationError("Für das Einreichen muss eine WhatsApp-Rufnummer verbunden sein.");
  const updated = await prisma.waTemplate.update({
    where: { id: template.id },
    data: { status: "SUBMITTED", submittedAt: new Date(), rejectionReason: null, syncAttempts: 0 },
  });
  await writeAudit(ctx, { action: "setter.template_submitted", entityType: "WaTemplate", entityId: template.id, after: { name: template.name } });
  if (connection.mode === "SANDBOX") {
    // Testverbindung: kein externer Aufruf — gleich durchlaufen lassen, statt auf den Worker zu warten.
    await templateSubmitJob({ templateId: template.id }, { attempts: 1, maxAttempts: 1 });
    return present(await prisma.waTemplate.findUniqueOrThrow({ where: { id: template.id } }));
  }
  await enqueue("setter.templateSubmit", { templateId: template.id }, { maxAttempts: 5, singletonKey: `wa-tpl-submit:${template.id}`, organizationId: ctx.organizationId });
  return present(updated);
}

/** „Status abrufen“ von Hand. */
export async function refreshTemplateStatus(ctx: ActorContext, id: string) {
  assertPermission(ctx, "setter.manage");
  const template = assertFound(await prisma.waTemplate.findFirst({ where: { id, ...scope(ctx) } }), "Die Vorlage wurde nicht gefunden.");
  if (!template.externalId) throw ValidationError("Die Vorlage wurde noch nicht bei Meta eingereicht.");
  await syncTemplate(template.id);
  return present(await prisma.waTemplate.findUniqueOrThrow({ where: { id: template.id } }));
}

/* ── Jobs ──────────────────────────────────────────────────────────────── */

export async function templateSubmitJob(payload: { templateId: string }, job: { attempts: number; maxAttempts: number }) {
  const template = await prisma.waTemplate.findUnique({ where: { id: payload.templateId } });
  if (!template || template.status !== "SUBMITTED") return;
  const connection = await resolveConnection(template.organizationId);
  try {
    if (!connection || !adapterReady(connection)) throw new Error("Keine einsatzbereite WhatsApp-Verbindung.");
    const organization = await prisma.organization.findUniqueOrThrow({ where: { id: template.organizationId }, select: { name: true } });
    const { text, order } = toPositional(template.body);
    const examples = order.map((name) => (name === "unternehmen" ? organization.name : (TEMPLATE_EXAMPLES[name] ?? name)));
    const result = await adapterFor(connection).submitTemplate({
      name: template.name,
      language: template.language,
      category: template.category,
      text,
      examples,
    });
    const status = mapTemplateStatus(result.status);
    await prisma.waTemplate.update({ where: { id: template.id }, data: { externalId: result.externalId, status, syncedAt: new Date() } });
    if (status !== "SUBMITTED") await announceStatus(template.organizationId, template.name, status, null);
    else {
      await enqueue("setter.templateSync", { templateId: template.id, n: 0 }, {
        runAt: new Date(Date.now() + 60_000),
        singletonKey: `wa-tpl-sync:${template.id}`,
        organizationId: template.organizationId,
      });
    }
  } catch (error) {
    if (job.attempts >= job.maxAttempts) {
      await prisma.waTemplate.update({
        where: { id: template.id },
        data: { status: "DRAFT", rejectionReason: `Einreichung fehlgeschlagen: ${error instanceof Error ? error.message : "unbekannter Fehler"}` },
      });
      return;
    }
    throw error;
  }
}

const MAX_SYNC = 30;

export async function templateSyncJob(payload: { templateId: string; n?: number }) {
  const n = payload.n ?? 0;
  const status = await syncTemplate(payload.templateId);
  if (status === "SUBMITTED" && n + 1 < MAX_SYNC) {
    const template = await prisma.waTemplate.findUnique({ where: { id: payload.templateId }, select: { organizationId: true } });
    await enqueue("setter.templateSync", { templateId: payload.templateId, n: n + 1 }, {
      runAt: new Date(Date.now() + Math.min(60 * 60_000, 60_000 * 2 ** (n + 1))),
      singletonKey: `wa-tpl-sync:${payload.templateId}`,
      organizationId: template?.organizationId ?? null,
    });
  }
}

async function syncTemplate(templateId: string): Promise<string | null> {
  const template = await prisma.waTemplate.findUnique({ where: { id: templateId } });
  if (!template?.externalId) return null;
  const connection = await resolveConnection(template.organizationId);
  if (!connection || !adapterReady(connection)) return template.status;
  const result = await adapterFor(connection).templateStatus(template.externalId);
  const status = mapTemplateStatus(result.status);
  await prisma.waTemplate.update({
    where: { id: template.id },
    data: { status, rejectionReason: result.rejectedReason, syncedAt: new Date(), syncAttempts: { increment: 1 } },
  });
  if (status !== template.status) await announceStatus(template.organizationId, template.name, status, result.rejectedReason);
  return status;
}

async function announceStatus(organizationId: string, name: string, status: string, reason: string | null) {
  if (status === "SUBMITTED") return;
  const ctx = await setterSystemContext(organizationId);
  const verb = status === "APPROVED" ? "genehmigt" : status === "REJECTED" ? "abgelehnt" : status === "PAUSED" ? "pausiert" : "deaktiviert";
  await notifyUsers(ctx, await setterManagers(organizationId), {
    type: "SETTER_TEMPLATE",
    title: `Vorlage „${name}“ ${verb}`,
    body: reason ? `Grund: ${reason}` : undefined,
    link: "/leads/setter?tab=flows",
    dedupeKey: `tpl:${name}:${status}`,
  });
}
