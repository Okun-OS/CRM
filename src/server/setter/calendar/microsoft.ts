import "server-only";
import { loadLiveConnection, requireCalendarId, withAccessToken, type TokenGrant } from "./credentials";
import {
  errorFromResponse,
  httpJson,
  microsoftCalendarConfig,
  microsoftGraphBaseUrl,
  microsoftLoginBaseUrl,
  providerMessage,
  sha256Hex,
  type HttpResponse,
} from "./http";
import { CalendarError, type CalendarProvider, type WritableCalendar } from "./types";

/**
 * Outlook / Microsoft 365 über Microsoft Graph (Leitfaden §11.5).
 *
 * Microsoft gibt bei jeder Erneuerung einen neuen Refresh-Token aus — der wird
 * sofort verschlüsselt gespeichert (siehe `accessTokenFor`). Doppelte Termine
 * verhindert `transactionId`, abgeleitet aus dem Buchungsschlüssel.
 */

const SERVICE = "Outlook-Kalender";

export const MICROSOFT_CALENDAR_SCOPES = ["offline_access", "User.Read", "Calendars.ReadWrite"] as const;

/** Höchstens so viele Seiten der Kalenderansicht — mehr gibt es in einem Buchungszeitraum nicht. */
const MAX_VIEW_PAGES = 20;

/** SHA-256 des Buchungsschlüssels im UUID-Format 8-4-4-4-12. */
export function microsoftTransactionId(idempotencyKey: string): string {
  const hex = sha256Hex(idempotencyKey);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function tenant(): string {
  return encodeURIComponent(microsoftCalendarConfig().tenant);
}

export function microsoftAuthorizeUrl(state: string, redirectUri: string): string {
  const { clientId } = microsoftCalendarConfig();
  if (!clientId) throw new CalendarError("Outlook ist nicht eingerichtet.", "not_configured");
  const params = new URLSearchParams({
    client_id: clientId,
    response_type: "code",
    redirect_uri: redirectUri,
    response_mode: "query",
    scope: MICROSOFT_CALENDAR_SCOPES.join(" "),
    prompt: "select_account",
    state,
  });
  return `${microsoftLoginBaseUrl()}/${tenant()}/oauth2/v2.0/authorize?${params.toString()}`;
}

/** Enthält die Zusage `Calendars.ReadWrite`? Microsoft liefert Scopes teils mit Ressourcen-Präfix. */
export function hasMicrosoftCalendarScope(granted: string[]): boolean {
  return granted.some((scope) => scope.split("/").pop()?.toLowerCase() === "calendars.readwrite");
}

async function tokenRequest(params: Record<string, string>): Promise<Record<string, unknown>> {
  const { clientId, clientSecret } = microsoftCalendarConfig();
  if (!clientId || !clientSecret) {
    throw new CalendarError("Outlook ist auf diesem Server nicht eingerichtet (MICROSOFT_CLIENT_ID, MICROSOFT_CLIENT_SECRET).", "not_configured");
  }
  const response = await httpJson("Microsoft", `${microsoftLoginBaseUrl()}/${tenant()}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({
      ...params,
      client_id: clientId,
      client_secret: clientSecret,
      scope: MICROSOFT_CALENDAR_SCOPES.join(" "),
    }).toString(),
  });
  if (response.ok && response.body) return response.body;
  throw tokenError(response);
}

function tokenError(response: HttpResponse): CalendarError {
  const code = typeof response.body?.error === "string" ? response.body.error : null;
  const detail = providerMessage(response.body);
  if (code === "invalid_client" || code === "unauthorized_client") {
    return new CalendarError(
      "Microsoft lehnt die Zugangsdaten der App ab. Bitte MICROSOFT_CLIENT_ID, MICROSOFT_CLIENT_SECRET und MICROSOFT_TENANT prüfen.",
      "not_configured",
      false,
      response.status,
    );
  }
  if (code === "invalid_grant" || code === "interaction_required" || response.status === 401) {
    return new CalendarError(
      "Der Zugriff auf den Outlook-Kalender ist abgelaufen oder wurde entzogen. Bitte neu verbinden.",
      "token_invalid",
      false,
      response.status,
    );
  }
  if (response.status === 429 || response.status >= 500) {
    return new CalendarError(`Die Microsoft-Anmeldung ist gerade gestört (HTTP ${response.status}).`, `http_${response.status}`, true, response.status);
  }
  return new CalendarError(
    `Die Microsoft-Anmeldung meldet einen Fehler (HTTP ${response.status})${detail ? `: ${detail}` : "."}`,
    `http_${response.status}`,
    false,
    response.status,
  );
}

export async function refreshMicrosoftToken(refreshToken: string): Promise<TokenGrant> {
  const body = await tokenRequest({ grant_type: "refresh_token", refresh_token: refreshToken });
  if (typeof body.access_token !== "string" || !body.access_token) {
    throw new CalendarError("Microsoft hat keinen Zugriffstoken geliefert.", "calendar_unavailable", true);
  }
  return {
    accessToken: body.access_token,
    expiresIn: typeof body.expires_in === "number" ? body.expires_in : Number(body.expires_in) || 3600,
    refreshToken: typeof body.refresh_token === "string" && body.refresh_token ? body.refresh_token : null,
  };
}

export async function exchangeMicrosoftCode(code: string, redirectUri: string) {
  const body = await tokenRequest({ grant_type: "authorization_code", code, redirect_uri: redirectUri });
  return {
    accessToken: typeof body.access_token === "string" ? body.access_token : null,
    refreshToken: typeof body.refresh_token === "string" && body.refresh_token ? body.refresh_token : null,
    scopes: typeof body.scope === "string" ? body.scope.split(/\s+/).filter(Boolean) : [],
  };
}

/**
 * Aufruf an Graph. Absolute Adressen (`@odata.nextLink`) werden nur zur
 * Graph-Adresse selbst verfolgt — der Zugriffstoken geht nie an einen fremden Host.
 */
async function graphApi(
  method: "GET" | "POST" | "DELETE",
  pathOrUrl: string,
  accessToken: string,
  options: { body?: unknown; headers?: Record<string, string> } = {},
): Promise<HttpResponse> {
  const base = microsoftGraphBaseUrl();
  let url: string;
  if (/^https?:\/\//i.test(pathOrUrl)) {
    if (new URL(pathOrUrl).origin !== new URL(base).origin) {
      throw new CalendarError("Microsoft Graph verweist auf eine unerwartete Adresse.", "calendar_unavailable");
    }
    url = pathOrUrl;
  } else {
    url = `${base}${pathOrUrl}`;
  }
  return httpJson(SERVICE, url, {
    method,
    headers: {
      authorization: `Bearer ${accessToken}`,
      accept: "application/json",
      ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
      ...options.headers,
    },
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
}

function graphError(response: HttpResponse): CalendarError {
  return errorFromResponse(SERVICE, response);
}

/** Konto-Bezeichnung: E-Mail-Adresse bzw. Anmeldename. */
export async function fetchMicrosoftAccount(accessToken: string): Promise<string | null> {
  const response = await graphApi("GET", "/v1.0/me?$select=mail,userPrincipalName", accessToken);
  if (!response.ok) throw graphError(response);
  const mail = response.body?.mail;
  const upn = response.body?.userPrincipalName;
  return (typeof mail === "string" && mail) || (typeof upn === "string" && upn) || null;
}

/** Kalender mit Schreibrecht; der Standardkalender zuerst. */
export async function listMicrosoftCalendars(accessToken: string): Promise<WritableCalendar[]> {
  const calendars: WritableCalendar[] = [];
  let next: string | null = "/v1.0/me/calendars?$select=id,name,canEdit,isDefaultCalendar&$top=100";
  for (let page = 0; page < 5 && next; page++) {
    const response = await graphApi("GET", next, accessToken);
    if (!response.ok) throw graphError(response);
    const items = Array.isArray(response.body?.value) ? (response.body.value as Record<string, unknown>[]) : [];
    for (const item of items) {
      if (typeof item.id !== "string" || item.canEdit !== true) continue;
      calendars.push({ id: item.id, name: typeof item.name === "string" && item.name ? item.name : "Kalender", primary: item.isDefaultCalendar === true });
    }
    const link = response.body?.["@odata.nextLink"];
    next = typeof link === "string" && link ? link : null;
  }
  return calendars.sort((a, b) => Number(b.primary) - Number(a.primary));
}

/** Graph-Zeitpunkt → UTC-ISO. Ohne Zeitzonenangabe ist die Zeit UTC (wir fragen mit `Prefer: outlook.timezone="UTC"`). */
export function parseGraphDateTime(value: unknown): string | null {
  const raw = (value as { dateTime?: unknown } | null)?.dateTime;
  if (typeof raw !== "string" || !raw) return null;
  const normalized = raw.replace(/(\.\d{3})\d+/, "$1");
  const date = new Date(/(Z|[+-]\d{2}:?\d{2})$/i.test(normalized) ? normalized : `${normalized}Z`);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** UTC-Zeitpunkt für Graph (`dateTime` ohne Versatz, `timeZone: "UTC"`). */
function graphDateTime(value: string): string {
  return new Date(value).toISOString().slice(0, 19);
}

/** Diese Einträge blockieren keine Zeit. */
const NOT_BUSY = new Set(["free", "workingelsewhere"]);

export const microsoftCalendarProvider: CalendarProvider = {
  async freeBusy(ctx, range) {
    const connection = await loadLiveConnection(ctx, "MICROSOFT");
    const calendarId = requireCalendarId(connection);
    return withAccessToken(connection, refreshMicrosoftToken, async (token) => {
      const busy: { start: string; end: string }[] = [];
      let next: string | null =
        `/v1.0/me/calendars/${encodeURIComponent(calendarId)}/calendarView` +
        `?startDateTime=${encodeURIComponent(new Date(range.from).toISOString())}` +
        `&endDateTime=${encodeURIComponent(new Date(range.to).toISOString())}` +
        `&$select=start,end,showAs,isCancelled&$top=200`;
      for (let page = 0; page < MAX_VIEW_PAGES && next; page++) {
        const response = await graphApi("GET", next, token, { headers: { prefer: 'outlook.timezone="UTC"' } });
        if (!response.ok) throw graphError(response);
        const items = Array.isArray(response.body?.value) ? (response.body.value as Record<string, unknown>[]) : [];
        for (const item of items) {
          if (item.isCancelled === true) continue;
          if (typeof item.showAs === "string" && NOT_BUSY.has(item.showAs.toLowerCase())) continue;
          const start = parseGraphDateTime(item.start);
          const end = parseGraphDateTime(item.end);
          if (start && end) busy.push({ start, end });
        }
        const link = response.body?.["@odata.nextLink"];
        next = typeof link === "string" && link ? link : null;
      }
      // Unvollständige Belegung hieße: womöglich belegte Zeiten anbieten.
      if (next) throw new CalendarError("Der Outlook-Kalender hat in diesem Zeitraum zu viele Einträge.", "calendar_unavailable");
      return busy;
    });
  },

  async createEvent(ctx, input) {
    const connection = await loadLiveConnection(ctx, "MICROSOFT");
    const calendarId = requireCalendarId(connection);
    return withAccessToken(connection, refreshMicrosoftToken, async (token) => {
      const response = await graphApi("POST", `/v1.0/me/calendars/${encodeURIComponent(calendarId)}/events`, token, {
        body: {
          subject: input.summary,
          body: { contentType: "text", content: input.description },
          start: { dateTime: graphDateTime(input.start), timeZone: "UTC" },
          end: { dateTime: graphDateTime(input.end), timeZone: "UTC" },
          attendees: input.attendeeEmail ? [{ emailAddress: { address: input.attendeeEmail }, type: "required" }] : [],
          transactionId: microsoftTransactionId(input.idempotencyKey),
          allowNewTimeProposals: false,
        },
      });
      if (!response.ok) throw graphError(response);
      const id = response.body?.id;
      // Erfolg erst mit Termin-ID; eine Wiederholung ist dank transactionId gefahrlos.
      if (typeof id !== "string" || !id) throw new CalendarError("Outlook hat keine Termin-ID geliefert.", "http_502", true, response.status);
      return { externalEventId: id };
    });
  },

  async cancelEvent(ctx, input) {
    const connection = await loadLiveConnection(ctx, "MICROSOFT");
    await withAccessToken(connection, refreshMicrosoftToken, async (token) => {
      const response = await graphApi("DELETE", `/v1.0/me/events/${encodeURIComponent(input.externalEventId)}`, token);
      // 404: bereits gelöscht — gilt als Erfolg.
      if (response.ok || response.status === 404) return;
      throw graphError(response);
    });
  },
};
