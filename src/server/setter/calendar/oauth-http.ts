import "server-only";
import { NextResponse, type NextRequest } from "next/server";
import { env } from "@/lib/env";
import { getActor } from "@/lib/auth/session";
import { takeRateLimit } from "@/lib/api/rate-limit";
import { logWarn } from "@/lib/logger";
import {
  calendarAuthorizeUrl,
  calendarSettingsUrl,
  completeCalendarOAuth,
  type CalendarConnectResult,
  type OAuthCalendarProvider,
} from "./oauth";

/**
 * Browser-Navigationen für die Kalender-Anmeldung (keine JSON-Schnittstelle):
 * `…/start` leitet zum Anbieter, `…/callback` zurück auf die Einstellungsseite
 * mit `?connect=ok|failed&reason=…`. In Adressen landen nie Tokens.
 */

const RATE_LIMIT = { limit: 20, windowMs: 10 * 60_000 };

function redirectTo(url: string): NextResponse {
  const response = NextResponse.redirect(url, 303);
  response.headers.set("cache-control", "no-store");
  response.headers.set("referrer-policy", "no-referrer");
  return response;
}

function limited(scope: string, userId: string): boolean {
  return !takeRateLimit({ key: `setter-calendar-oauth-${scope}:${userId}`, ...RATE_LIMIT }).allowed;
}

export function calendarOAuthStartHandler(provider: OAuthCalendarProvider) {
  return async function GET(): Promise<NextResponse> {
    const ctx = await getActor();
    if (!ctx) return redirectTo(new URL("/login", env().APP_URL).toString());
    if (limited("start", ctx.userId)) return redirectTo(calendarSettingsUrl(provider, { ok: false, reason: "rate_limited" }));
    const target = calendarAuthorizeUrl(ctx, provider);
    if (!target.ok) logWarn("setter.calendar.connect_failed", { provider, reason: target.reason });
    return redirectTo(target.ok ? target.url : calendarSettingsUrl(provider, target));
  };
}

export function calendarOAuthCallbackHandler(provider: OAuthCalendarProvider) {
  return async function GET(req: NextRequest): Promise<NextResponse> {
    const params = req.nextUrl.searchParams;
    let result: CalendarConnectResult;
    try {
      const ctx = await getActor();
      if (ctx && limited("callback", ctx.userId)) {
        result = { ok: false, reason: "rate_limited" };
      } else {
        result = await completeCalendarOAuth(ctx, provider, {
          code: params.get("code"),
          state: params.get("state"),
          error: params.get("error"),
        });
      }
    } catch (error) {
      // Bewusst ohne Meldungstext: Er könnte Teile der Anfrage enthalten.
      logWarn("setter.calendar.callback_failed", { provider, error: error instanceof Error ? error.name : "unknown" });
      result = { ok: false, reason: "provider_error" };
    }
    if (!result.ok) logWarn("setter.calendar.connect_failed", { provider, reason: result.reason });
    return redirectTo(calendarSettingsUrl(provider, result));
  };
}
