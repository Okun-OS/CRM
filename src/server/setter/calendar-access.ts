import "server-only";
import { createHash } from "node:crypto";
import { prisma } from "@/lib/db";
import { CalendarError, type CalendarContext, type CalendarProvider } from "./calendar/types";

/**
 * Zugang zum Kalender einer Setter-Buchung. Der Testkalender liest belegte
 * Zeiten aus den Terminen im CRM; Google und Outlook kommen über die
 * Provider in `calendar/` dazu.
 */

const sandboxCalendar: CalendarProvider = {
  async freeBusy(ctx, range) {
    const meetings = await prisma.meeting.findMany({
      where: {
        organizationId: ctx.organizationId,
        calendarConnectionId: ctx.connectionId,
        status: "SCHEDULED",
        deletedAt: null,
        startAt: { lt: new Date(range.to) },
        endAt: { gt: new Date(range.from) },
      },
      select: { startAt: true, endAt: true },
    });
    return meetings.map((meeting) => ({ start: meeting.startAt.toISOString(), end: meeting.endAt.toISOString() }));
  },
  async createEvent(_ctx, input) {
    return { externalEventId: `sandbox_${createHash("sha256").update(input.idempotencyKey).digest("hex").slice(0, 24)}` };
  },
  async cancelEvent() {
    // Testkalender: nichts zu tun.
  },
};

type Resolver = (organizationId: string, connectionId: string) => Promise<{ provider: CalendarProvider; ctx: CalendarContext } | null>;
const state = globalThis as unknown as { okunCalendarResolver?: Resolver };

/** Die echten Provider (Google, Outlook) melden sich hier an. */
export function registerCalendarResolver(resolver: Resolver): void {
  state.okunCalendarResolver = resolver;
}

export async function calendarFor(organizationId: string, connectionId: string): Promise<{ provider: CalendarProvider; ctx: CalendarContext; sandbox: boolean }> {
  const connection = await prisma.calendarConnection.findFirst({
    where: { id: connectionId, organizationId, status: "CONNECTED" },
    select: { id: true, provider: true },
  });
  if (!connection) throw new CalendarError("Der Kalender ist nicht verbunden.", "not_configured");
  const ctx: CalendarContext = { organizationId, connectionId: connection.id, provider: connection.provider };
  if (connection.provider === "SANDBOX") return { provider: sandboxCalendar, ctx, sandbox: true };
  const resolved = state.okunCalendarResolver ? await state.okunCalendarResolver(organizationId, connection.id) : null;
  if (!resolved) throw new CalendarError("Für diesen Kalender ist noch keine Anbindung eingerichtet.", "not_configured");
  return { ...resolved, sandbox: false };
}
