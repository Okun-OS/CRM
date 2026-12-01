import "server-only";
import type { CalendarContext, CalendarProvider } from "./calendar/types";
import { calendarProviderFor } from "./calendar/providers";

/**
 * Zugang zum Kalender einer Setter-Buchung. Der Testkalender liest belegte
 * Zeiten aus den Terminen im CRM; Google und Outlook gehen über ihre Provider
 * in `calendar/` (Tokens werden dort geladen, nie hier).
 */
export async function calendarFor(organizationId: string, connectionId: string): Promise<{ provider: CalendarProvider; ctx: CalendarContext; sandbox: boolean }> {
  const { provider, ctx } = await calendarProviderFor(organizationId, connectionId);
  return { provider, ctx, sandbox: ctx.provider === "SANDBOX" };
}
