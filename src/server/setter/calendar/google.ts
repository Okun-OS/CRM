import "server-only";
import { loadLiveConnection, requireCalendarId, withAccessToken, type TokenGrant } from "./credentials";
import {
  errorFromResponse,
  googleAuthorizeBaseUrl,
  googleCalendarBaseUrl,
  googleCalendarConfig,
  googleOAuthBaseUrl,
  httpJson,
  providerMessage,
  sha256Hex,
  type HttpResponse,
} from "./http";
import { CalendarError, type CalendarProvider, type WritableCalendar } from "./types";

/**
 * Google Kalender (Leitfaden §11.4). Gespeichert wird nur der Refresh-Token;
 * Termine bekommen eine aus dem Buchungsschlüssel abgeleitete ID, sodass eine
 * Wiederholung nie einen zweiten Termin erzeugt.
 */

const SERVICE = "Google Kalender";

export const GOOGLE_CALENDAR_SCOPES = [
  "https://www.googleapis.com/auth/calendar.readonly",
  "https://www.googleapis.com/auth/calendar.events",
] as const;

/** Vollzugriff deckt beide benötigten Berechtigungen ab. */
const GOOGLE_FULL_CALENDAR_SCOPE = "https://www.googleapis.com/auth/calendar";

/** Termin-ID aus dem Buchungsschlüssel: „okn“ + 40 Hex-Zeichen (Google erlaubt a–v und 0–9). */
export function googleEventId(idempotencyKey: string): string {
  return `okn${sha256Hex(idempotencyKey).slice(0, 40)}`;
}

export function googleAuthorizeUrl(state: string, redirectUri: string): string {
  const { clientId } = googleCalendarConfig();
  if (!clientId) throw new CalendarError("Google Kalender ist nicht eingerichtet.", "not_configured");
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: GOOGLE_CALENDAR_SCOPES.join(" "),
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "true",
    state,
  });
  return `${googleAuthorizeBaseUrl()}/o/oauth2/v2/auth?${params.toString()}`;
}

/** Fehlen erteilte Berechtigungen? Liefert die fehlenden. */
export function missingGoogleScopes(granted: string[]): string[] {
  if (granted.includes(GOOGLE_FULL_CALENDAR_SCOPE)) return [];
  return GOOGLE_CALENDAR_SCOPES.filter((scope) => !granted.includes(scope));
}

async function tokenRequest(params: Record<string, string>): Promise<Record<string, unknown>> {
  const { clientId, clientSecret } = googleCalendarConfig();
  if (!clientId || !clientSecret) {
    throw new CalendarError("Google Kalender ist auf diesem Server nicht eingerichtet (GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET).", "not_configured");
  }
  const response = await httpJson("Google", `${googleOAuthBaseUrl()}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({ ...params, client_id: clientId, client_secret: clientSecret }).toString(),
  });
  if (response.ok && response.body) return response.body;
  throw tokenError(response);
}

function tokenError(response: HttpResponse): CalendarError {
  const code = typeof response.body?.error === "string" ? response.body.error : null;
  const detail = providerMessage(response.body);
  if (code === "invalid_client" || code === "unauthorized_client") {
    return new CalendarError(
      "Google lehnt die Zugangsdaten der App ab. Bitte GOOGLE_OAUTH_CLIENT_ID und GOOGLE_OAUTH_CLIENT_SECRET prüfen.",
      "not_configured",
      false,
      response.status,
    );
  }
  if (code === "invalid_grant" || response.status === 401) {
    return new CalendarError(
      "Der Zugriff auf den Google Kalender ist abgelaufen oder wurde entzogen. Bitte neu verbinden.",
      "token_invalid",
      false,
      response.status,
    );
  }
  if (response.status === 429 || response.status >= 500) {
    return new CalendarError(`Die Google-Anmeldung ist gerade gestört (HTTP ${response.status}).`, `http_${response.status}`, true, response.status);
  }
  return new CalendarError(
    `Die Google-Anmeldung meldet einen Fehler (HTTP ${response.status})${detail ? `: ${detail}` : "."}`,
    `http_${response.status}`,
    false,
    response.status,
  );
}

export async function refreshGoogleToken(refreshToken: string): Promise<TokenGrant> {
  const body = await tokenRequest({ grant_type: "refresh_token", refresh_token: refreshToken });
  if (typeof body.access_token !== "string" || !body.access_token) {
    throw new CalendarError("Google hat keinen Zugriffstoken geliefert.", "calendar_unavailable", true);
  }
  return {
    accessToken: body.access_token,
    expiresIn: typeof body.expires_in === "number" ? body.expires_in : 3600,
    refreshToken: typeof body.refresh_token === "string" ? body.refresh_token : null,
  };
}

export async function exchangeGoogleCode(code: string, redirectUri: string) {
  const body = await tokenRequest({ grant_type: "authorization_code", code, redirect_uri: redirectUri });
  return {
    accessToken: typeof body.access_token === "string" ? body.access_token : null,
    refreshToken: typeof body.refresh_token === "string" && body.refresh_token ? body.refresh_token : null,
    scopes: typeof body.scope === "string" ? body.scope.split(/\s+/).filter(Boolean) : [],
  };
}

async function googleApi(
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  accessToken: string,
  options: { query?: Record<string, string>; body?: unknown } = {},
): Promise<HttpResponse> {
  const query = new URLSearchParams(options.query ?? {});
  const url = `${googleCalendarBaseUrl()}${path}${query.size ? `?${query.toString()}` : ""}`;
  return httpJson(SERVICE, url, {
    method,
    headers: {
      authorization: `Bearer ${accessToken}`,
      accept: "application/json",
      ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
}

/** Google meldet Kontingent-Überschreitungen auch mit 403 — die sind wiederholbar. */
function googleError(response: HttpResponse): CalendarError {
  const reason = ((response.body?.error as { errors?: { reason?: string }[] } | undefined)?.errors ?? [])[0]?.reason;
  const rateLimited = response.status === 403 && (reason === "rateLimitExceeded" || reason === "userRateLimitExceeded");
  return errorFromResponse(SERVICE, response, { rateLimited });
}

/** Kalender, in die das Konto schreiben darf; der Hauptkalender zuerst. */
export async function listGoogleCalendars(accessToken: string): Promise<WritableCalendar[]> {
  const calendars: WritableCalendar[] = [];
  let pageToken: string | null = null;
  for (let page = 0; page < 5; page++) {
    const response = await googleApi("GET", "/calendar/v3/users/me/calendarList", accessToken, {
      query: { minAccessRole: "writer", maxResults: "250", ...(pageToken ? { pageToken } : {}) },
    });
    if (!response.ok) throw googleError(response);
    const items = Array.isArray(response.body?.items) ? (response.body.items as Record<string, unknown>[]) : [];
    for (const item of items) {
      if (typeof item.id !== "string" || item.deleted === true) continue;
      const name = [item.summaryOverride, item.summary].find((value): value is string => typeof value === "string" && value.length > 0);
      calendars.push({ id: item.id, name: name ?? item.id, primary: item.primary === true });
    }
    pageToken = typeof response.body?.nextPageToken === "string" ? response.body.nextPageToken : null;
    if (!pageToken) break;
  }
  return calendars.sort((a, b) => Number(b.primary) - Number(a.primary));
}

function iso(value: string): string {
  return new Date(value).toISOString();
}

export const googleCalendarProvider: CalendarProvider = {
  async freeBusy(ctx, range) {
    const connection = await loadLiveConnection(ctx, "GOOGLE");
    const calendarId = requireCalendarId(connection);
    return withAccessToken(connection, refreshGoogleToken, async (token) => {
      const response = await googleApi("POST", "/calendar/v3/freeBusy", token, {
        body: { timeMin: iso(range.from), timeMax: iso(range.to), timeZone: "UTC", items: [{ id: calendarId }] },
      });
      if (!response.ok) throw googleError(response);
      const calendars = (response.body?.calendars ?? {}) as Record<string, { busy?: { start: string; end: string }[]; errors?: { reason?: string }[] }>;
      const entry = calendars[calendarId];
      if (!entry || (entry.errors?.length ?? 0) > 0) {
        const reason = entry?.errors?.[0]?.reason;
        throw new CalendarError(
          `Der Google Kalender ist nicht erreichbar${reason ? ` (${reason})` : ""}.`,
          "calendar_unavailable",
          reason === "backendError" || reason === "internalError",
        );
      }
      return (entry.busy ?? []).map((slot) => ({ start: iso(slot.start), end: iso(slot.end) }));
    });
  },

  async createEvent(ctx, input) {
    const connection = await loadLiveConnection(ctx, "GOOGLE");
    const calendarId = requireCalendarId(connection);
    const eventId = googleEventId(input.idempotencyKey);
    const sendUpdates = input.attendeeEmail ? "all" : "none";
    const eventsPath = `/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`;
    return withAccessToken(connection, refreshGoogleToken, async (token) => {
      const created = await googleApi("POST", eventsPath, token, {
        query: { sendUpdates },
        body: {
          id: eventId,
          summary: input.summary,
          description: input.description,
          start: { dateTime: iso(input.start), timeZone: input.timezone },
          end: { dateTime: iso(input.end), timeZone: input.timezone },
          ...(input.attendeeEmail ? { attendees: [{ email: input.attendeeEmail }] } : {}),
          reminders: { useDefault: true },
        },
      });
      if (created.ok) return { externalEventId: typeof created.body?.id === "string" ? created.body.id : eventId };
      if (created.status !== 409) throw googleError(created);

      // Dieselbe Buchung gibt es schon (z. B. Wiederholung nach Zeitüberschreitung).
      const existing = await googleApi("GET", `${eventsPath}/${eventId}`, token);
      if (!existing.ok) throw googleError(existing);
      if (existing.body?.status === "cancelled") {
        const restored = await googleApi("PATCH", `${eventsPath}/${eventId}`, token, { query: { sendUpdates }, body: { status: "confirmed" } });
        if (!restored.ok) throw googleError(restored);
      }
      return { externalEventId: eventId };
    });
  },

  async cancelEvent(ctx, input) {
    const connection = await loadLiveConnection(ctx, "GOOGLE");
    const calendarId = requireCalendarId(connection);
    await withAccessToken(connection, refreshGoogleToken, async (token) => {
      const response = await googleApi(
        "DELETE",
        `/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(input.externalEventId)}`,
        token,
        { query: { sendUpdates: "all" } },
      );
      // 404/410: bereits gelöscht — gilt als Erfolg.
      if (response.ok || response.status === 404 || response.status === 410) return;
      throw googleError(response);
    });
  },
};
