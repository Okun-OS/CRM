import "server-only";
import { createHmac, randomBytes } from "node:crypto";
import { prisma } from "@/lib/db";
import { env } from "@/lib/env";
import { constantTimeEquals, encryptSecret } from "@/lib/crypto";
import { can, type ActorContext } from "@/lib/context";
import { writeAudit } from "@/lib/audit";
import { logWarn } from "@/lib/logger";
import { exchangeGoogleCode, googleAuthorizeUrl, listGoogleCalendars, missingGoogleScopes } from "./google";
import { calendarMissingConfig } from "./http";
import { exchangeMicrosoftCode, fetchMicrosoftAccount, hasMicrosoftCalendarScope, listMicrosoftCalendars, microsoftAuthorizeUrl } from "./microsoft";
import { forgetAccessToken } from "./credentials";
import { CalendarError, type WritableCalendar } from "./types";

/**
 * Kalender per OAuth verbinden (Leitfaden §11.4, §11.5, §12).
 *
 * `state` ist mit einem aus SESSION_SECRET abgeleiteten HMAC signiert und an
 * Mandant, Nutzer, Anbieter und eine Ablaufzeit (10 Minuten) gebunden; der
 * Rückruf prüft ihn gegen die aktuelle Sitzung. Gespeichert wird nur der
 * Refresh-Token, verschlüsselt — nie in Adressen, Logs oder Antworten.
 */

export type OAuthCalendarProvider = "GOOGLE" | "MICROSOFT";

export const CALENDAR_OAUTH_SLUGS: Record<OAuthCalendarProvider, string> = {
  GOOGLE: "google_calendar",
  MICROSOFT: "microsoft_calendar",
};

export const CALENDAR_SETTINGS_PATH = "/settings/integrations/calendar";

const STATE_TTL_MS = 10 * 60_000;
const STATE_CONTEXT = "okun.setter-calendar-oauth.v1";

export type CalendarConnectFailure =
  | "cancelled"
  | "state"
  | "session"
  | "permission"
  | "not_configured"
  | "scopes"
  | "token_exchange"
  | "no_refresh_token"
  | "no_calendar"
  | "provider_error"
  | "rate_limited";

export type CalendarConnectResult = { ok: true; connectionId: string } | { ok: false; reason: CalendarConnectFailure };

export function calendarRedirectUri(provider: OAuthCalendarProvider): string {
  return new URL(`/api/integrations/${CALENDAR_OAUTH_SLUGS[provider]}/callback`, env().APP_URL).toString();
}

/** Zurück auf die Einstellungsseite, mit dem Ergebnis in `?connect=`. */
export function calendarSettingsUrl(provider: OAuthCalendarProvider, result: { ok: true } | { ok: false; reason: CalendarConnectFailure }): string {
  const url = new URL(CALENDAR_SETTINGS_PATH, env().APP_URL);
  url.searchParams.set("provider", CALENDAR_OAUTH_SLUGS[provider]);
  url.searchParams.set("connect", result.ok ? "ok" : "failed");
  if (!result.ok) url.searchParams.set("reason", result.reason);
  return url.toString();
}

type StatePayload = { o: string; u: string; p: OAuthCalendarProvider; e: number; n: string };

function stateSignature(encodedPayload: string): string {
  return createHmac("sha256", env().SESSION_SECRET).update(`${STATE_CONTEXT}.${encodedPayload}`).digest("base64url");
}

export function signCalendarState(
  input: { organizationId: string; userId: string; provider: OAuthCalendarProvider },
  now = Date.now(),
): string {
  const payload: StatePayload = {
    o: input.organizationId,
    u: input.userId,
    p: input.provider,
    e: now + STATE_TTL_MS,
    n: randomBytes(12).toString("base64url"),
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return `${encoded}.${stateSignature(encoded)}`;
}

/**
 * `state` prüfen: Signatur, Anbieter und Ablaufzeit (sonst „state“), dann
 * Mandant und Nutzer der aktuellen Sitzung (sonst „session“).
 */
export function verifyCalendarState(
  state: string | null | undefined,
  expected: { organizationId: string; userId: string; provider: OAuthCalendarProvider },
  now = Date.now(),
): "ok" | "state" | "session" {
  if (!state || state.length > 2000) return "state";
  const [encoded, signature, extra] = state.split(".");
  if (!encoded || !signature || extra !== undefined) return "state";
  if (!constantTimeEquals(signature, stateSignature(encoded))) return "state";
  let payload: Partial<StatePayload>;
  try {
    payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as Partial<StatePayload>;
  } catch {
    return "state";
  }
  if (payload.p !== expected.provider || typeof payload.e !== "number" || payload.e < now) return "state";
  if (payload.o !== expected.organizationId || payload.u !== expected.userId) return "session";
  return "ok";
}

/** Adresse der Anmeldung beim Anbieter — oder ein Grund, warum es nicht geht. */
export function calendarAuthorizeUrl(
  ctx: ActorContext,
  provider: OAuthCalendarProvider,
): { ok: true; url: string } | { ok: false; reason: CalendarConnectFailure } {
  if (!can(ctx, "setter.manage")) return { ok: false, reason: "permission" };
  if (calendarMissingConfig(provider).length > 0) return { ok: false, reason: "not_configured" };
  const state = signCalendarState({ organizationId: ctx.organizationId, userId: ctx.userId, provider });
  const redirectUri = calendarRedirectUri(provider);
  return { ok: true, url: provider === "GOOGLE" ? googleAuthorizeUrl(state, redirectUri) : microsoftAuthorizeUrl(state, redirectUri) };
}

/** Abbruch durch die Person vs. sonstiger Fehler beim Anbieter. */
const CANCEL_ERRORS = new Set(["access_denied", "user_cancelled", "consent_required", "interaction_required", "login_required"]);

type Grant = { accountLabel: string; calendars: WritableCalendar[]; refreshToken: string };

async function obtainGrant(provider: OAuthCalendarProvider, code: string): Promise<Grant | CalendarConnectFailure> {
  const redirectUri = calendarRedirectUri(provider);
  let exchanged: { accessToken: string | null; refreshToken: string | null; scopes: string[] };
  try {
    exchanged = provider === "GOOGLE" ? await exchangeGoogleCode(code, redirectUri) : await exchangeMicrosoftCode(code, redirectUri);
  } catch (error) {
    logWarn("setter.calendar.code_exchange_failed", {
      provider,
      code: error instanceof CalendarError ? error.code : "unexpected",
      status: error instanceof CalendarError ? error.httpStatus : null,
    });
    return error instanceof CalendarError && error.code === "not_configured" ? "not_configured" : "token_exchange";
  }

  const scopesOk = provider === "GOOGLE" ? missingGoogleScopes(exchanged.scopes).length === 0 : hasMicrosoftCalendarScope(exchanged.scopes);
  if (!scopesOk) return "scopes";
  if (!exchanged.accessToken) return "token_exchange";
  if (!exchanged.refreshToken) return "no_refresh_token";

  try {
    if (provider === "GOOGLE") {
      const calendars = await listGoogleCalendars(exchanged.accessToken);
      if (calendars.length === 0) return "no_calendar";
      // Die ID des Hauptkalenders ist die E-Mail-Adresse des Google-Kontos.
      const primary = calendars.find((calendar) => calendar.primary) ?? calendars[0];
      return { accountLabel: primary.id, calendars, refreshToken: exchanged.refreshToken };
    }
    const [account, calendars] = await Promise.all([fetchMicrosoftAccount(exchanged.accessToken), listMicrosoftCalendars(exchanged.accessToken)]);
    if (calendars.length === 0) return "no_calendar";
    return { accountLabel: account ?? "Microsoft-Konto", calendars, refreshToken: exchanged.refreshToken };
  } catch (error) {
    logWarn("setter.calendar.account_lookup_failed", {
      provider,
      code: error instanceof CalendarError ? error.code : "unexpected",
      status: error instanceof CalendarError ? error.httpStatus : null,
    });
    return "provider_error";
  }
}

/**
 * Rückruf des Anbieters verarbeiten. Liefert nur ein Ergebnis mit Grund —
 * niemals Tokens. Ein bestehendes Konto derselben Organisation wird erneuert
 * statt doppelt angelegt; der gewählte Kalender bleibt, solange es ihn gibt.
 */
export async function completeCalendarOAuth(
  ctx: ActorContext | null,
  provider: OAuthCalendarProvider,
  query: { code?: string | null; state?: string | null; error?: string | null },
): Promise<CalendarConnectResult> {
  if (query.error) return { ok: false, reason: CANCEL_ERRORS.has(query.error) ? "cancelled" : "provider_error" };
  if (!ctx) return { ok: false, reason: "session" };
  const stateCheck = verifyCalendarState(query.state, { organizationId: ctx.organizationId, userId: ctx.userId, provider });
  if (stateCheck !== "ok") return { ok: false, reason: stateCheck };
  if (!can(ctx, "setter.manage")) return { ok: false, reason: "permission" };
  if (calendarMissingConfig(provider).length > 0) return { ok: false, reason: "not_configured" };
  if (!query.code || query.code.length > 4096) return { ok: false, reason: "provider_error" };

  const grant = await obtainGrant(provider, query.code);
  if (typeof grant === "string") return { ok: false, reason: grant };

  const existing = await prisma.calendarConnection.findFirst({
    where: { organizationId: ctx.organizationId, provider, accountLabel: grant.accountLabel },
    orderBy: { updatedAt: "desc" },
    select: { id: true, calendarId: true },
  });
  const chosen = grant.calendars.find((calendar) => calendar.id === existing?.calendarId) ?? grant.calendars[0];
  const data = {
    status: "CONNECTED" as const,
    accountLabel: grant.accountLabel,
    calendarId: chosen.id,
    calendarName: chosen.name,
    credentialsCipher: encryptSecret(grant.refreshToken),
    connectedById: ctx.userId,
    connectedAt: new Date(),
    lastError: null,
    lastErrorAt: null,
  };
  const connection = existing
    ? await prisma.calendarConnection.update({ where: { id: existing.id }, data, select: { id: true } })
    : await prisma.calendarConnection.create({ data: { organizationId: ctx.organizationId, provider, ...data }, select: { id: true } });
  forgetAccessToken(connection.id);

  await writeAudit(ctx, {
    action: "setter.calendar.connected",
    entityType: "CalendarConnection",
    entityId: connection.id,
    after: { provider, accountLabel: grant.accountLabel, calendarName: chosen.name, reconnected: Boolean(existing) },
  });
  return { ok: true, connectionId: connection.id };
}
