/**
 * Kalender-Schnittstelle des Setters (Leitfaden §11.3) — gemeinsam für
 * Google, Outlook und den Testkalender. Belegte Zeiten in UTC (ISO).
 */

export type CalendarProviderKind = "GOOGLE" | "MICROSOFT" | "SANDBOX";

export type CalendarContext = {
  organizationId: string;
  connectionId: string;
  provider: CalendarProviderKind;
};

export type CalendarEventInput = {
  start: string;
  end: string;
  timezone: string;
  summary: string;
  description: string;
  attendeeEmail?: string | null;
  /** Aus dem Buchungsschlüssel: dieselbe Buchung entsteht nie doppelt. */
  idempotencyKey: string;
};

/** Ein Kalender, in den das verbundene Konto schreiben darf. */
export type WritableCalendar = { id: string; name: string; primary: boolean };

export interface CalendarProvider {
  freeBusy(ctx: CalendarContext, range: { from: string; to: string }): Promise<{ start: string; end: string }[]>;
  createEvent(ctx: CalendarContext, input: CalendarEventInput): Promise<{ externalEventId: string }>;
  /** Bereits gelöscht gilt als Erfolg. */
  cancelEvent(ctx: CalendarContext, input: { externalEventId: string }): Promise<void>;
}

export type CalendarErrorCode =
  | "calendar_unavailable"
  | "token_invalid"
  | "permission"
  | "slot_taken"
  | "not_configured"
  | `http_${number}`;

export class CalendarError extends Error {
  constructor(
    message: string,
    readonly code: CalendarErrorCode,
    readonly retryable = false,
    readonly httpStatus: number | null = null,
  ) {
    super(message);
    this.name = "CalendarError";
  }
}
