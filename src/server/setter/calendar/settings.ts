import "server-only";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { assertPermission, type ActorContext } from "@/lib/context";
import { assertFound, scope } from "@/lib/tenant";
import { writeAudit } from "@/lib/audit";
import { IntegrationNotConnected, ValidationError } from "@/lib/api/errors";
import { TEST_CALENDAR_NOTE } from "@/lib/setter/codes";
import { forgetAccessToken, loadLiveConnection, withAccessToken } from "./credentials";
import { listGoogleCalendars, refreshGoogleToken } from "./google";
import { calendarMissingConfig, microsoftCalendarConfig } from "./http";
import { listMicrosoftCalendars, refreshMicrosoftToken } from "./microsoft";
import { calendarRedirectUri } from "./oauth";
import { CALENDAR_PROVIDER_LABELS } from "./providers";
import { CalendarError, type CalendarProviderKind } from "./types";

/**
 * Einstellungen → Integrationen → Kalender für den WhatsApp-Setter.
 *
 * Verbindungen auflisten (ohne Zugangsdaten), beschreibbare Kalender zeigen,
 * einen wählen, einen Testkalender anlegen und trennen. Lesen mit
 * `setter.read`, alles Schreibende mit `setter.manage`.
 */

export const SANDBOX_CALENDAR_ID = "sandbox";

export type CalendarConnectionView = {
  id: string;
  provider: CalendarProviderKind;
  providerLabel: string;
  status: "CONNECTED" | "DISCONNECTED" | "ERROR";
  isSandbox: boolean;
  accountLabel: string | null;
  calendarId: string | null;
  calendarName: string | null;
  connectedAt: string | null;
  connectedByName: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
};

export type CalendarChoice = { id: string; name: string; label: string; primary: boolean };

/** Verbindungen des Mandanten — nie mit Zugangsdaten. Getrennte nur auf Wunsch. */
export async function listCalendarConnections(
  ctx: ActorContext,
  options: { includeDisconnected?: boolean } = {},
): Promise<CalendarConnectionView[]> {
  assertPermission(ctx, "setter.read");
  const rows = await prisma.calendarConnection.findMany({
    where: { ...scope(ctx), ...(options.includeDisconnected ? {} : { status: { not: "DISCONNECTED" } }) },
    orderBy: { createdAt: "asc" },
    select: {
      id: true,
      provider: true,
      status: true,
      accountLabel: true,
      calendarId: true,
      calendarName: true,
      connectedById: true,
      connectedAt: true,
      lastError: true,
      lastErrorAt: true,
    },
  });
  const userIds = Array.from(new Set(rows.map((row) => row.connectedById).filter((id): id is string => Boolean(id))));
  const users = userIds.length ? await prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } }) : [];
  return rows.map((row) => ({
    id: row.id,
    provider: row.provider,
    providerLabel: CALENDAR_PROVIDER_LABELS[row.provider],
    status: row.status,
    isSandbox: row.provider === "SANDBOX",
    accountLabel: row.accountLabel,
    calendarId: row.calendarId,
    calendarName: row.calendarName,
    connectedAt: row.connectedAt?.toISOString() ?? null,
    connectedByName: users.find((user) => user.id === row.connectedById)?.name ?? null,
    lastError: row.lastError,
    lastErrorAt: row.lastErrorAt?.toISOString() ?? null,
  }));
}

/** Alles für die Einstellungsseite: Verbindungen und Stand der Einrichtung auf dem Server. */
export async function getCalendarSettings(ctx: ActorContext) {
  assertPermission(ctx, "setter.read");
  return {
    connections: await listCalendarConnections(ctx),
    setup: {
      google: { missing: calendarMissingConfig("GOOGLE"), redirectUri: calendarRedirectUri("GOOGLE") },
      microsoft: {
        missing: calendarMissingConfig("MICROSOFT"),
        redirectUri: calendarRedirectUri("MICROSOFT"),
        tenant: microsoftCalendarConfig().tenant,
      },
    },
    sandboxNote: TEST_CALENDAR_NOTE,
  };
}

async function findConnection(ctx: ActorContext, id: string) {
  return assertFound(
    await prisma.calendarConnection.findFirst({
      where: { id, ...scope(ctx), status: { not: "DISCONNECTED" } },
      select: { id: true, provider: true, status: true, accountLabel: true, calendarId: true, calendarName: true },
    }),
    "Die Kalender-Verbindung wurde nicht gefunden.",
  );
}

/** Fehler der Kalender-Anbindung als verständliche API-Antwort. */
function asAppError(error: unknown): unknown {
  if (!(error instanceof CalendarError)) return error;
  if (error.code === "not_configured" || error.code === "token_invalid") {
    return IntegrationNotConnected(
      error.code === "token_invalid" ? error.message : "Der Kalender ist nicht (mehr) verbunden. Bitte neu verbinden.",
    );
  }
  return ValidationError(error.message);
}

async function writableCalendars(ctx: ActorContext, connection: { id: string; provider: CalendarProviderKind }): Promise<CalendarChoice[]> {
  if (connection.provider === "SANDBOX") {
    return [{ id: SANDBOX_CALENDAR_ID, name: TEST_CALENDAR_NOTE, label: TEST_CALENDAR_NOTE, primary: true }];
  }
  try {
    const live = await loadLiveConnection({ organizationId: ctx.organizationId, connectionId: connection.id }, connection.provider);
    const calendars =
      connection.provider === "GOOGLE"
        ? await withAccessToken(live, refreshGoogleToken, listGoogleCalendars)
        : await withAccessToken(live, refreshMicrosoftToken, listMicrosoftCalendars);
    const suffix = connection.provider === "GOOGLE" ? " (Hauptkalender)" : " (Standardkalender)";
    return calendars.map((calendar) => ({ ...calendar, label: calendar.primary ? `${calendar.name}${suffix}` : calendar.name }));
  } catch (error) {
    throw asAppError(error);
  }
}

/** Kalender, in die das verbundene Konto schreiben darf (Standard- bzw. Hauptkalender zuerst). */
export async function listWritableCalendars(ctx: ActorContext, connectionId: string): Promise<CalendarChoice[]> {
  assertPermission(ctx, "setter.read");
  return writableCalendars(ctx, await findConnection(ctx, connectionId));
}

const selectSchema = z.object({
  calendarId: z.string({ error: "Bitte einen Kalender wählen." }).trim().min(1, "Bitte einen Kalender wählen.").max(1024),
});

/** Kalender wählen, in den der Setter bucht — nur aus den beschreibbaren des Kontos. */
export async function selectCalendar(ctx: ActorContext, connectionId: string, input: z.input<typeof selectSchema>) {
  assertPermission(ctx, "setter.manage");
  const { calendarId } = selectSchema.parse(input);
  const connection = await findConnection(ctx, connectionId);
  if (connection.provider === "SANDBOX") throw ValidationError("Der Testkalender hat nur einen Kalender.");
  const chosen = (await writableCalendars(ctx, connection)).find((calendar) => calendar.id === calendarId);
  if (!chosen) throw ValidationError("Dieser Kalender ist nicht verfügbar oder das Konto darf dort keine Termine anlegen.");
  await prisma.calendarConnection.update({
    where: { id: connection.id },
    data: { calendarId: chosen.id, calendarName: chosen.name },
  });
  await writeAudit(ctx, {
    action: "setter.calendar.selected",
    entityType: "CalendarConnection",
    entityId: connection.id,
    before: { calendarName: connection.calendarName },
    after: { calendarName: chosen.name },
  });
  return { id: connection.id, calendarId: chosen.id, calendarName: chosen.name };
}

/** Testkalender anlegen (bzw. den vorhandenen wieder verbinden) — es entstehen nie echte Termine. */
export async function createSandboxCalendar(ctx: ActorContext) {
  assertPermission(ctx, "setter.manage");
  const existing = await prisma.calendarConnection.findFirst({
    where: { ...scope(ctx), provider: "SANDBOX" },
    orderBy: { createdAt: "asc" },
    select: { id: true, status: true },
  });
  if (existing?.status === "CONNECTED") return { id: existing.id, created: false };
  const data = {
    status: "CONNECTED" as const,
    accountLabel: "Testkalender",
    calendarId: SANDBOX_CALENDAR_ID,
    calendarName: TEST_CALENDAR_NOTE,
    credentialsCipher: null,
    connectedById: ctx.userId,
    connectedAt: new Date(),
    lastError: null,
    lastErrorAt: null,
  };
  const connection = existing
    ? await prisma.calendarConnection.update({ where: { id: existing.id }, data, select: { id: true } })
    : await prisma.calendarConnection.create({ data: { organizationId: ctx.organizationId, provider: "SANDBOX", ...data }, select: { id: true } });
  await writeAudit(ctx, {
    action: "setter.calendar.connected",
    entityType: "CalendarConnection",
    entityId: connection.id,
    after: { provider: "SANDBOX", accountLabel: TEST_CALENDAR_NOTE },
  });
  return { id: connection.id, created: true };
}

/**
 * Trennen: Zugangsdaten löschen, Status „getrennt“. Bereits gebuchte Termine
 * bleiben im Kalender und im CRM; neue Buchungen sind danach nicht möglich.
 */
export async function disconnectCalendar(ctx: ActorContext, connectionId: string) {
  assertPermission(ctx, "setter.manage");
  const connection = assertFound(
    await prisma.calendarConnection.findFirst({
      where: { id: connectionId, ...scope(ctx) },
      select: { id: true, provider: true, status: true, accountLabel: true },
    }),
    "Die Kalender-Verbindung wurde nicht gefunden.",
  );
  await prisma.calendarConnection.update({
    where: { id: connection.id },
    data: { status: "DISCONNECTED", credentialsCipher: null, lastError: null, lastErrorAt: null },
  });
  forgetAccessToken(connection.id);
  if (connection.status !== "DISCONNECTED") {
    await writeAudit(ctx, {
      action: "setter.calendar.disconnected",
      entityType: "CalendarConnection",
      entityId: connection.id,
      before: { provider: connection.provider, accountLabel: connection.accountLabel },
    });
  }
  return { ok: true };
}
