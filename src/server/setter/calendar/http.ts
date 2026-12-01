import "server-only";
import { createHash } from "node:crypto";
import { CalendarError } from "./types";

/**
 * Gemeinsame Bausteine der Kalender-Anbindungen (Leitfaden §11.3–11.5):
 * Konfiguration aus der Umgebung, HTTP mit Zeitlimit und typisierte Fehler.
 *
 * Die Basis-URLs lassen sich für Tests auf lokale Nachbauten umbiegen
 * (`*_BASE_URL`) — ohne Angabe gehen die Aufrufe an die echten Dienste.
 */

const TIMEOUT_MS = 15_000;

function trimmed(name: string): string | null {
  return process.env[name]?.trim() || null;
}

function baseUrl(name: string, fallback: string): string {
  return (trimmed(name) ?? fallback).replace(/\/+$/, "");
}

export const googleOAuthBaseUrl = () => baseUrl("GOOGLE_OAUTH_BASE_URL", "https://oauth2.googleapis.com");
export const googleAuthorizeBaseUrl = () => baseUrl("GOOGLE_AUTHORIZE_BASE_URL", "https://accounts.google.com");
export const googleCalendarBaseUrl = () => baseUrl("GOOGLE_CALENDAR_BASE_URL", "https://www.googleapis.com");
export const microsoftLoginBaseUrl = () => baseUrl("MICROSOFT_LOGIN_BASE_URL", "https://login.microsoftonline.com");
export const microsoftGraphBaseUrl = () => baseUrl("MICROSOFT_GRAPH_BASE_URL", "https://graph.microsoft.com");

export function googleCalendarConfig() {
  return { clientId: trimmed("GOOGLE_OAUTH_CLIENT_ID"), clientSecret: trimmed("GOOGLE_OAUTH_CLIENT_SECRET") };
}

export function microsoftCalendarConfig() {
  return {
    clientId: trimmed("MICROSOFT_CLIENT_ID"),
    clientSecret: trimmed("MICROSOFT_CLIENT_SECRET"),
    tenant: trimmed("MICROSOFT_TENANT") ?? "common",
  };
}

/** Welche Variablen für einen Anbieter fehlen — für die Einstellungsseite. */
export function calendarMissingConfig(provider: "GOOGLE" | "MICROSOFT"): string[] {
  if (provider === "GOOGLE") {
    const config = googleCalendarConfig();
    return [config.clientId ? null : "GOOGLE_OAUTH_CLIENT_ID", config.clientSecret ? null : "GOOGLE_OAUTH_CLIENT_SECRET"].filter(
      (name): name is string => name !== null,
    );
  }
  const config = microsoftCalendarConfig();
  return [config.clientId ? null : "MICROSOFT_CLIENT_ID", config.clientSecret ? null : "MICROSOFT_CLIENT_SECRET"].filter(
    (name): name is string => name !== null,
  );
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export type HttpResponse = { status: number; ok: boolean; body: Record<string, unknown> | null };

/**
 * Ein Aufruf mit Zeitlimit. Netzwerkfehler und Zeitüberschreitung werden zu
 * einem wiederholbaren `CalendarError` — gefahrlos, weil Termin-IDs aus dem
 * Buchungsschlüssel folgen. Tokens tauchen in keiner Fehlermeldung auf.
 */
export async function httpJson(service: string, url: string, init: RequestInit): Promise<HttpResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(url, { ...init, signal: controller.signal, cache: "no-store" });
  } catch (error) {
    throw new CalendarError(
      controller.signal.aborted
        ? `${service} hat nicht rechtzeitig geantwortet.`
        : `${service} ist nicht erreichbar: ${(error as Error).message}`,
      "calendar_unavailable",
      true,
      null,
    );
  } finally {
    clearTimeout(timer);
  }
  const text = await response.text().catch(() => "");
  let body: Record<string, unknown> | null = null;
  if (text) {
    try {
      const parsed: unknown = JSON.parse(text);
      body = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
    } catch {
      body = null;
    }
  }
  return { status: response.status, ok: response.ok, body };
}

/** Fehlermeldung aus den Antworten von Google und Microsoft (API und Token-Endpunkt). */
export function providerMessage(body: Record<string, unknown> | null): string | null {
  if (!body) return null;
  const error = body.error;
  if (error && typeof error === "object") {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message) return message.slice(0, 300);
  }
  const description = body.error_description;
  if (typeof description === "string" && description) return description.split(/\r?\n/)[0].slice(0, 300);
  if (typeof error === "string" && error) return error;
  return null;
}

/**
 * HTTP-Status → typisierter Fehler. 429 und 5xx sind wiederholbar, 401 heißt
 * Zugriff abgelaufen, 403 fehlende Berechtigung, 404 Kalender nicht verfügbar.
 */
export function errorFromResponse(service: string, response: HttpResponse, options: { rateLimited?: boolean } = {}): CalendarError {
  const detail = providerMessage(response.body);
  const suffix = detail ? ` (${detail})` : "";
  const status = response.status;
  if (status === 401) {
    return new CalendarError(`Der Zugriff auf den ${service} ist abgelaufen oder wurde entzogen. Bitte neu verbinden.${suffix}`, "token_invalid", false, status);
  }
  if (status === 429 || status >= 500 || options.rateLimited) {
    return new CalendarError(`${service} ist gerade überlastet oder gestört (HTTP ${status}).${suffix}`, `http_${status}`, true, status);
  }
  if (status === 403) {
    return new CalendarError(`${service} verweigert den Zugriff. Fehlt eine Berechtigung?${suffix}`, "permission", false, status);
  }
  if (status === 404) {
    return new CalendarError(`Der ${service} ist nicht verfügbar (gelöscht oder kein Zugriff mehr).${suffix}`, "calendar_unavailable", false, status);
  }
  return new CalendarError(`${service} meldet einen Fehler (HTTP ${status}).${suffix}`, `http_${status}`, false, status);
}
