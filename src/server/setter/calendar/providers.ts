import "server-only";
import { prisma } from "@/lib/db";
import { TEST_CALENDAR_NOTE } from "@/lib/setter/codes";
import { googleCalendarProvider } from "./google";
import { calendarMissingConfig, sha256Hex } from "./http";
import { microsoftCalendarProvider } from "./microsoft";
import { CalendarError, type CalendarContext, type CalendarProvider, type CalendarProviderKind } from "./types";

/**
 * Einstieg für die Terminbuchung: `calendarProviderFor` liefert zur Verbindung
 * des Mandanten die passende Umsetzung der Kalender-Schnittstelle (§11.3).
 * Zugangsdaten bleiben im Server; `ctx` enthält nur Kennungen.
 */

/**
 * Testkalender – kein echter Termin. Belegt ist, was der Setter in diesem
 * Testkalender schon gebucht hat (Termine des Mandanten mit dieser Verbindung).
 */
export const sandboxCalendarProvider: CalendarProvider = {
  async freeBusy(ctx, range) {
    const meetings = await prisma.meeting.findMany({
      where: {
        organizationId: ctx.organizationId,
        calendarConnectionId: ctx.connectionId,
        deletedAt: null,
        status: "SCHEDULED",
        startAt: { lt: new Date(range.to) },
        endAt: { gt: new Date(range.from) },
      },
      select: { startAt: true, endAt: true },
      orderBy: { startAt: "asc" },
    });
    return meetings.map((meeting) => ({ start: meeting.startAt.toISOString(), end: meeting.endAt.toISOString() }));
  },

  async createEvent(_ctx, input) {
    return { externalEventId: sandboxEventId(input.idempotencyKey) };
  },

  async cancelEvent() {
    // Nichts zu tun: Im Testkalender existiert kein externer Termin.
  },
};

export function sandboxEventId(idempotencyKey: string): string {
  return `sandbox_${sha256Hex(idempotencyKey).slice(0, 24)}`;
}

const PROVIDERS: Record<CalendarProviderKind, CalendarProvider> = {
  GOOGLE: googleCalendarProvider,
  MICROSOFT: microsoftCalendarProvider,
  SANDBOX: sandboxCalendarProvider,
};

export function calendarProviderImplementation(kind: CalendarProviderKind): CalendarProvider {
  return PROVIDERS[kind];
}

export const CALENDAR_PROVIDER_LABELS: Record<CalendarProviderKind, string> = {
  GOOGLE: "Google Kalender",
  MICROSOFT: "Outlook / Microsoft 365",
  SANDBOX: "Testkalender",
};

/** Sichtbarer Hinweis bei jedem Testkalender (Leitfaden §2.9). */
export const SANDBOX_CALENDAR_NOTE = TEST_CALENDAR_NOTE;

/** Wert für `Meeting.calendarProvider` (google | microsoft | sandbox). */
export function meetingCalendarProvider(kind: CalendarProviderKind): "google" | "microsoft" | "sandbox" {
  return kind.toLowerCase() as "google" | "microsoft" | "sandbox";
}

export type CalendarConnectionSummary = {
  id: string;
  provider: CalendarProviderKind;
  calendarId: string | null;
  calendarName: string | null;
  accountLabel: string | null;
};

/**
 * Kalender-Umsetzung samt Kontext für eine Verbindung des Mandanten. Die
 * Verbindung muss zum Mandanten gehören und verbunden sein; Live-Kalender
 * brauchen zusätzlich gespeicherte Zugangsdaten, einen gewählten Kalender und
 * die App-Konfiguration auf dem Server. Sonst `CalendarError("not_configured")`.
 */
export async function calendarProviderFor(
  organizationId: string,
  connectionId: string,
): Promise<{ provider: CalendarProvider; ctx: CalendarContext; connection: CalendarConnectionSummary }> {
  const connection = await prisma.calendarConnection.findFirst({
    where: { id: connectionId, organizationId },
    select: { id: true, provider: true, status: true, calendarId: true, calendarName: true, accountLabel: true, credentialsCipher: true },
  });
  if (!connection || connection.status !== "CONNECTED") {
    throw new CalendarError("Es ist kein Kalender verbunden.", "not_configured");
  }
  if (connection.provider !== "SANDBOX") {
    if (!connection.credentialsCipher) throw new CalendarError("Der Kalender ist nicht verbunden.", "not_configured");
    if (!connection.calendarId) throw new CalendarError("Für diese Verbindung ist noch kein Kalender gewählt.", "not_configured");
    if (calendarMissingConfig(connection.provider).length > 0) {
      throw new CalendarError("Die Kalender-Anbindung ist auf diesem Server nicht eingerichtet.", "not_configured");
    }
  }
  return {
    provider: PROVIDERS[connection.provider],
    ctx: { organizationId, connectionId: connection.id, provider: connection.provider },
    connection: {
      id: connection.id,
      provider: connection.provider,
      calendarId: connection.calendarId,
      calendarName: connection.calendarName,
      accountLabel: connection.accountLabel,
    },
  };
}
