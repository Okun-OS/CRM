import { createHash } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { prisma } from "@/lib/db";
import { decryptSecret, encryptSecret } from "@/lib/crypto";
import type { ActorContext } from "@/lib/context";
import { CalendarError, type CalendarContext, type CalendarProviderKind } from "@/server/setter/calendar/types";
import { resetCalendarTokenCache } from "@/server/setter/calendar/credentials";
import { googleCalendarProvider, googleEventId } from "@/server/setter/calendar/google";
import { microsoftCalendarProvider, microsoftTransactionId } from "@/server/setter/calendar/microsoft";
import { calendarProviderFor, sandboxCalendarProvider, sandboxEventId } from "@/server/setter/calendar/providers";
import { completeCalendarOAuth, signCalendarState, verifyCalendarState } from "@/server/setter/calendar/oauth";
import {
  createSandboxCalendar,
  disconnectCalendar,
  getCalendarSettings,
  listCalendarConnections,
  listWritableCalendars,
  selectCalendar,
} from "@/server/setter/calendar/settings";
import { GET as googleStart } from "@/app/api/integrations/google_calendar/start/route";
import { GET as googleCallback } from "@/app/api/integrations/google_calendar/callback/route";
import { GET as microsoftStart } from "@/app/api/integrations/microsoft_calendar/start/route";
import { GET as microsoftCallback } from "@/app/api/integrations/microsoft_calendar/callback/route";
import { addMember, createTestOrganization } from "./setup/factories";

/**
 * Kalender des WhatsApp-Setters (Leitfaden §11.3–11.5, §12): Google Kalender,
 * Outlook/Microsoft 365 und Testkalender. Google und Microsoft sind lokal
 * nachgebildet — kein Test berührt einen echten Dienst.
 */

const session = vi.hoisted(() => ({ actor: null as ActorContext | null }));
vi.mock("@/lib/auth/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/session")>()),
  getActor: async () => session.actor,
}));


const GOOGLE_OAUTH = "http://google-oauth.test";
const GOOGLE_ACCOUNTS = "http://google-accounts.test";
const GOOGLE_API = "http://google-api.test";
const MS_LOGIN = "http://ms-login.test";
const MS_GRAPH = "http://ms-graph.test";
const APP_URL = process.env.APP_URL ?? "http://localhost:3000";

const GOOGLE_SCOPES = "https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/calendar.readonly";
const MS_SCOPES = "https://graph.microsoft.com/Calendars.ReadWrite https://graph.microsoft.com/User.Read openid profile";

type Call = { method: string; url: URL; headers: Headers; body: string };
let calls: Call[] = [];

type FakeEvent = { status: string; body: Record<string, unknown> };
let google: {
  refreshToken: string;
  issued: Set<string>;
  tokenCalls: number;
  grantedScope: string;
  calendars: Record<string, unknown>[];
  busy: { start: string; end: string }[];
  freeBusyErrors: { domain: string; reason: string }[] | null;
  events: Map<string, FakeEvent>;
  createStatus: number | null;
  missingDeleteStatus: 404 | 410;
};
let microsoft: {
  currentRefresh: string;
  issued: Set<string>;
  tokenCalls: number;
  grantedScope: string;
  me: Record<string, unknown>;
  calendars: Record<string, unknown>[];
  pages: Record<string, unknown>[][];
  endlessPages: boolean;
  foreignNextLink: boolean;
  events: Map<string, { id: string; body: Record<string, unknown> }>;
  /** Läuft, während Microsoft den Token erneuert — z. B. Trennen mittendrin. */
  beforeRefresh: (() => Promise<void>) | null;
};
let counter = 0;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function bearer(headers: Headers): string {
  return (headers.get("authorization") ?? "").replace(/^Bearer /, "");
}

async function fakeFetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
  const url = new URL(String(input));
  const method = init.method ?? "GET";
  const headers = new Headers(init.headers);
  const body = typeof init.body === "string" ? init.body : "";
  calls.push({ method, url, headers, body });

  if (url.origin === GOOGLE_OAUTH && url.pathname === "/token") {
    google.tokenCalls++;
    const form = new URLSearchParams(body);
    if (form.get("client_id") !== "google-client" || form.get("client_secret") !== "google-secret") return json({ error: "invalid_client" }, 401);
    if (form.get("grant_type") === "refresh_token") {
      if (form.get("refresh_token") !== google.refreshToken) return json({ error: "invalid_grant", error_description: "Token has been expired or revoked." }, 400);
      const accessToken = `g-access-${++counter}`;
      google.issued.add(accessToken);
      return json({ access_token: accessToken, expires_in: 3599, token_type: "Bearer", scope: GOOGLE_SCOPES });
    }
    if (form.get("grant_type") === "authorization_code") {
      if (form.get("code") !== "google-code") return json({ error: "invalid_grant" }, 400);
      if (form.get("redirect_uri") !== `${APP_URL}/api/integrations/google_calendar/callback`) return json({ error: "redirect_uri_mismatch" }, 400);
      const accessToken = `g-access-${++counter}`;
      google.issued.add(accessToken);
      return json({ access_token: accessToken, refresh_token: google.refreshToken, expires_in: 3599, scope: google.grantedScope });
    }
    return json({ error: "unsupported_grant_type" }, 400);
  }

  if (url.origin === GOOGLE_API) {
    if (!google.issued.has(bearer(headers))) return json({ error: { code: 401, message: "Invalid Credentials" } }, 401);
    if (url.pathname === "/calendar/v3/freeBusy" && method === "POST") {
      const request = JSON.parse(body) as { items: { id: string }[] };
      const id = request.items[0].id;
      return json({ kind: "calendar#freeBusy", calendars: { [id]: google.freeBusyErrors ? { errors: google.freeBusyErrors } : { busy: google.busy } } });
    }
    if (url.pathname === "/calendar/v3/users/me/calendarList") return json({ items: google.calendars });
    const match = url.pathname.match(/^\/calendar\/v3\/calendars\/([^/]+)\/events(?:\/([^/]+))?$/);
    if (match) {
      const eventId = match[2] ? decodeURIComponent(match[2]) : null;
      if (!eventId && method === "POST") {
        if (google.createStatus) return json({ error: { code: google.createStatus, message: "Fehler" } }, google.createStatus);
        const event = JSON.parse(body) as Record<string, unknown>;
        if (google.events.has(String(event.id))) return json({ error: { code: 409, message: "The requested identifier already exists." } }, 409);
        google.events.set(String(event.id), { status: "confirmed", body: event });
        return json({ ...event, status: "confirmed" });
      }
      if (eventId && method === "GET") {
        const event = google.events.get(eventId);
        return event ? json({ ...event.body, id: eventId, status: event.status }) : json({ error: { code: 404, message: "Not Found" } }, 404);
      }
      if (eventId && method === "PATCH") {
        const event = google.events.get(eventId);
        if (!event) return json({ error: { code: 404, message: "Not Found" } }, 404);
        event.status = String((JSON.parse(body) as { status: string }).status);
        return json({ ...event.body, id: eventId, status: event.status });
      }
      if (eventId && method === "DELETE") {
        if (!google.events.has(eventId)) return json({ error: { code: google.missingDeleteStatus, message: "Gone" } }, google.missingDeleteStatus);
        google.events.delete(eventId);
        return new Response(null, { status: 204 });
      }
    }
    return json({ error: { code: 404, message: "Not Found" } }, 404);
  }

  if (url.origin === MS_LOGIN && url.pathname === "/common/oauth2/v2.0/token") {
    microsoft.tokenCalls++;
    const form = new URLSearchParams(body);
    if (form.get("client_id") !== "ms-client" || form.get("client_secret") !== "ms-secret") return json({ error: "invalid_client" }, 401);
    if (form.get("grant_type") === "refresh_token") {
      if (form.get("refresh_token") !== microsoft.currentRefresh) return json({ error: "invalid_grant", error_description: "AADSTS70000: The provided grant has expired." }, 400);
      if (microsoft.beforeRefresh) await microsoft.beforeRefresh();
      // Microsoft gibt bei jeder Erneuerung einen neuen Refresh-Token aus.
      microsoft.currentRefresh = `ms-refresh-${++counter}`;
      const accessToken = `ms-access-${++counter}`;
      microsoft.issued.add(accessToken);
      return json({ access_token: accessToken, refresh_token: microsoft.currentRefresh, expires_in: 3600, scope: MS_SCOPES });
    }
    if (form.get("grant_type") === "authorization_code") {
      if (form.get("code") !== "ms-code") return json({ error: "invalid_grant" }, 400);
      const accessToken = `ms-access-${++counter}`;
      microsoft.issued.add(accessToken);
      return json({ access_token: accessToken, refresh_token: microsoft.currentRefresh, expires_in: 3600, scope: microsoft.grantedScope });
    }
    return json({ error: "unsupported_grant_type" }, 400);
  }

  if (url.origin === MS_GRAPH) {
    if (!microsoft.issued.has(bearer(headers))) return json({ error: { code: "InvalidAuthenticationToken", message: "Access token has expired." } }, 401);
    if (url.pathname === "/v1.0/me") return json(microsoft.me);
    if (url.pathname === "/v1.0/me/calendars") return json({ value: microsoft.calendars });
    const view = url.pathname.match(/^\/v1\.0\/me\/calendars\/([^/]+)\/calendarView$/);
    if (view) {
      const page = Number(url.searchParams.get("$skiptoken") ?? "0");
      const items = microsoft.pages[page] ?? [];
      const hasNext = microsoft.endlessPages || page + 1 < microsoft.pages.length;
      const next = new URL(url.toString());
      if (microsoft.foreignNextLink) next.host = "evil.test";
      next.searchParams.set("$skiptoken", String(page + 1));
      return json({ value: items, ...(hasNext ? { "@odata.nextLink": next.toString() } : {}) });
    }
    const create = url.pathname.match(/^\/v1\.0\/me\/calendars\/([^/]+)\/events$/);
    if (create && method === "POST") {
      const event = JSON.parse(body) as Record<string, unknown>;
      const key = String(event.transactionId);
      const existing = microsoft.events.get(key);
      if (existing) return json({ ...existing.body, id: existing.id }, 201);
      const id = `AAMk-${++counter}`;
      microsoft.events.set(key, { id, body: event });
      return json({ ...event, id }, 201);
    }
    const remove = url.pathname.match(/^\/v1\.0\/me\/events\/([^/]+)$/);
    if (remove && method === "DELETE") {
      const id = decodeURIComponent(remove[1]);
      const entry = [...microsoft.events.entries()].find(([, event]) => event.id === id);
      if (!entry) return json({ error: { code: "ErrorItemNotFound", message: "Not found" } }, 404);
      microsoft.events.delete(entry[0]);
      return new Response(null, { status: 204 });
    }
    return json({ error: { code: "NotFound", message: "Not found" } }, 404);
  }

  throw new Error(`Unerwarteter Aufruf nach draußen: ${method} ${url.toString()}`);
}

const ENV = {
  GOOGLE_OAUTH_CLIENT_ID: "google-client",
  GOOGLE_OAUTH_CLIENT_SECRET: "google-secret",
  GOOGLE_OAUTH_BASE_URL: GOOGLE_OAUTH,
  GOOGLE_AUTHORIZE_BASE_URL: GOOGLE_ACCOUNTS,
  GOOGLE_CALENDAR_BASE_URL: GOOGLE_API,
  MICROSOFT_CLIENT_ID: "ms-client",
  MICROSOFT_CLIENT_SECRET: "ms-secret",
  MICROSOFT_LOGIN_BASE_URL: MS_LOGIN,
  MICROSOFT_GRAPH_BASE_URL: MS_GRAPH,
};
const previousEnv = Object.fromEntries(Object.keys(ENV).map((key) => [key, process.env[key]]));

beforeEach(() => {
  calls = [];
  Object.assign(process.env, ENV);
  delete process.env.MICROSOFT_TENANT;
  resetCalendarTokenCache();
  google = {
    refreshToken: "g-refresh-geheim",
    issued: new Set(),
    tokenCalls: 0,
    grantedScope: GOOGLE_SCOPES,
    calendars: [
      { id: "team@group.calendar.google.com", summary: "Team", accessRole: "writer" },
      { id: "mia@example.test", summary: "mia@example.test", primary: true, accessRole: "owner" },
    ],
    busy: [],
    freeBusyErrors: null,
    events: new Map(),
    createStatus: null,
    missingDeleteStatus: 404,
  };
  microsoft = {
    currentRefresh: "ms-refresh-geheim",
    issued: new Set(),
    tokenCalls: 0,
    grantedScope: MS_SCOPES,
    me: { mail: "max@contoso.test", userPrincipalName: "max@contoso.onmicrosoft.test" },
    calendars: [
      { id: "cal-geburtstage", name: "Geburtstage", canEdit: false, isDefaultCalendar: false },
      { id: "cal-projekt", name: "Projekt", canEdit: true, isDefaultCalendar: false },
      { id: "cal-default", name: "Kalender", canEdit: true, isDefaultCalendar: true },
    ],
    pages: [],
    endlessPages: false,
    foreignNextLink: false,
    events: new Map(),
    beforeRefresh: null,
  };
  session.actor = null;
  vi.stubGlobal("fetch", fakeFetch);
});

afterAll(() => {
  vi.unstubAllGlobals();
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function liveConnection(ctx: ActorContext, provider: Exclude<CalendarProviderKind, "SANDBOX">, refreshToken: string, calendarId: string) {
  return prisma.calendarConnection.create({
    data: {
      organizationId: ctx.organizationId,
      provider,
      status: "CONNECTED",
      accountLabel: provider === "GOOGLE" ? "mia@example.test" : "max@contoso.test",
      calendarId,
      calendarName: "Kalender",
      credentialsCipher: encryptSecret(refreshToken),
      connectedById: ctx.userId,
      connectedAt: new Date(),
    },
  });
}

function contextOf(ctx: ActorContext, connection: { id: string; provider: CalendarProviderKind }): CalendarContext {
  return { organizationId: ctx.organizationId, connectionId: connection.id, provider: connection.provider };
}

async function expectCalendarError(promise: Promise<unknown>, code: string, retryable?: boolean) {
  const error = await promise.then(
    () => null,
    (cause: unknown) => cause,
  );
  expect(error).toBeInstanceOf(CalendarError);
  expect((error as CalendarError).code).toBe(code);
  if (retryable !== undefined) expect((error as CalendarError).retryable).toBe(retryable);
  return error as CalendarError;
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

const EVENT = {
  start: "2026-12-08T09:00:00.000Z",
  end: "2026-12-08T09:30:00.000Z",
  timezone: "Europe/Berlin",
  summary: "OKUN: Termin mit Mia (Muster GmbH)",
  description: "Vereinbart per WhatsApp über OKUN CRM.",
  attendeeEmail: "mia.lead@example.test",
  idempotencyKey: "setter-book:conv_1:2026-12-08T09:00:00.000Z",
};

/* ── Google Kalender ───────────────────────────────────────────────────── */

describe("Google Kalender", () => {
  it("liest belegte Zeiten per freeBusy und erneuert den Zugriffstoken nur einmal", async () => {
    const { ctx } = await createTestOrganization();
    const connection = await liveConnection(ctx, "GOOGLE", google.refreshToken, "mia@example.test");
    google.busy = [{ start: "2026-12-08T10:00:00Z", end: "2026-12-08T11:00:00Z" }];

    const range = { from: "2026-12-08T00:00:00.000Z", to: "2026-12-09T00:00:00.000Z" };
    const first = await googleCalendarProvider.freeBusy(contextOf(ctx, connection), range);
    const second = await googleCalendarProvider.freeBusy(contextOf(ctx, connection), range);

    expect(first).toEqual([{ start: "2026-12-08T10:00:00.000Z", end: "2026-12-08T11:00:00.000Z" }]);
    expect(second).toEqual(first);
    expect(google.tokenCalls).toBe(1);
    const request = calls.find((call) => call.url.pathname === "/calendar/v3/freeBusy")!;
    expect(JSON.parse(request.body)).toEqual({ timeMin: range.from, timeMax: range.to, timeZone: "UTC", items: [{ id: "mia@example.test" }] });
  });

  it("meldet Fehler aus freeBusy als „Kalender nicht erreichbar“", async () => {
    const { ctx } = await createTestOrganization();
    const connection = await liveConnection(ctx, "GOOGLE", google.refreshToken, "mia@example.test");
    google.freeBusyErrors = [{ domain: "global", reason: "notFound" }];
    await expectCalendarError(
      googleCalendarProvider.freeBusy(contextOf(ctx, connection), { from: EVENT.start, to: EVENT.end }),
      "calendar_unavailable",
      false,
    );
  });

  it("legt Termine mit deterministischer ID an — eine Wiederholung liefert denselben Termin", async () => {
    const { ctx } = await createTestOrganization();
    const connection = await liveConnection(ctx, "GOOGLE", google.refreshToken, "mia@example.test");
    const expectedId = `okn${sha256(EVENT.idempotencyKey).slice(0, 40)}`;
    expect(googleEventId(EVENT.idempotencyKey)).toBe(expectedId);
    // Google erlaubt in Termin-IDs nur a–v und 0–9.
    expect(expectedId).toMatch(/^[a-v0-9]{5,1024}$/);

    const created = await googleCalendarProvider.createEvent(contextOf(ctx, connection), EVENT);
    expect(created.externalEventId).toBe(expectedId);
    const post = calls.find((call) => call.method === "POST" && call.url.pathname.endsWith("/events"))!;
    expect(post.url.pathname).toBe("/calendar/v3/calendars/mia%40example.test/events");
    expect(post.url.searchParams.get("sendUpdates")).toBe("all");
    expect(JSON.parse(post.body)).toMatchObject({
      id: expectedId,
      summary: EVENT.summary,
      description: EVENT.description,
      start: { dateTime: EVENT.start, timeZone: "Europe/Berlin" },
      end: { dateTime: EVENT.end, timeZone: "Europe/Berlin" },
      attendees: [{ email: EVENT.attendeeEmail }],
      reminders: { useDefault: true },
    });

    // Zweiter Versuch (z. B. nach Zeitüberschreitung): 409 → vorhandenen Termin lesen.
    calls = [];
    const again = await googleCalendarProvider.createEvent(contextOf(ctx, connection), EVENT);
    expect(again.externalEventId).toBe(expectedId);
    expect(google.events.size).toBe(1);
    expect(calls.map((call) => call.method)).toEqual(["POST", "GET"]);
  });

  it("schickt ohne Teilnehmer keine Einladung (sendUpdates=none)", async () => {
    const { ctx } = await createTestOrganization();
    const connection = await liveConnection(ctx, "GOOGLE", google.refreshToken, "mia@example.test");
    await googleCalendarProvider.createEvent(contextOf(ctx, connection), { ...EVENT, attendeeEmail: null, idempotencyKey: "ohne-teilnehmer" });
    const post = calls.find((call) => call.method === "POST" && call.url.pathname.endsWith("/events"))!;
    expect(post.url.searchParams.get("sendUpdates")).toBe("none");
    expect(JSON.parse(post.body)).not.toHaveProperty("attendees");
  });

  it("stellt einen abgesagten Termin mit derselben ID per PATCH wieder her", async () => {
    const { ctx } = await createTestOrganization();
    const connection = await liveConnection(ctx, "GOOGLE", google.refreshToken, "mia@example.test");
    const eventId = googleEventId(EVENT.idempotencyKey);
    google.events.set(eventId, { status: "cancelled", body: { id: eventId } });

    const result = await googleCalendarProvider.createEvent(contextOf(ctx, connection), EVENT);
    expect(result.externalEventId).toBe(eventId);
    const patch = calls.find((call) => call.method === "PATCH")!;
    expect(patch.url.pathname).toBe(`/calendar/v3/calendars/mia%40example.test/events/${eventId}`);
    expect(JSON.parse(patch.body)).toEqual({ status: "confirmed" });
    expect(google.events.get(eventId)?.status).toBe("confirmed");
  });

  it("ordnet Fehler beim Anlegen typisiert zu: 404 nicht verfügbar, 429/5xx wiederholbar, 403 Berechtigung", async () => {
    const { ctx } = await createTestOrganization();
    const connection = await liveConnection(ctx, "GOOGLE", google.refreshToken, "mia@example.test");
    google.createStatus = 404;
    await expectCalendarError(googleCalendarProvider.createEvent(contextOf(ctx, connection), EVENT), "calendar_unavailable", false);
    google.createStatus = 429;
    await expectCalendarError(googleCalendarProvider.createEvent(contextOf(ctx, connection), EVENT), "http_429", true);
    google.createStatus = 503;
    const error = await expectCalendarError(googleCalendarProvider.createEvent(contextOf(ctx, connection), EVENT), "http_503", true);
    expect(error.httpStatus).toBe(503);
    google.createStatus = 403;
    await expectCalendarError(googleCalendarProvider.createEvent(contextOf(ctx, connection), EVENT), "permission", false);
  });

  it("sagt Termine mit sendUpdates=all ab; 404 und 410 gelten als bereits gelöscht", async () => {
    const { ctx } = await createTestOrganization();
    const connection = await liveConnection(ctx, "GOOGLE", google.refreshToken, "mia@example.test");
    const { externalEventId } = await googleCalendarProvider.createEvent(contextOf(ctx, connection), EVENT);

    await googleCalendarProvider.cancelEvent(contextOf(ctx, connection), { externalEventId });
    const remove = calls.find((call) => call.method === "DELETE")!;
    expect(remove.url.searchParams.get("sendUpdates")).toBe("all");
    expect(google.events.size).toBe(0);

    await expect(googleCalendarProvider.cancelEvent(contextOf(ctx, connection), { externalEventId })).resolves.toBeUndefined();
    google.missingDeleteStatus = 410;
    await expect(googleCalendarProvider.cancelEvent(contextOf(ctx, connection), { externalEventId })).resolves.toBeUndefined();
  });

  it("markiert die Verbindung als fehlerhaft, wenn Google den Refresh-Token ablehnt", async () => {
    const { ctx } = await createTestOrganization();
    const connection = await liveConnection(ctx, "GOOGLE", "widerrufener-token", "mia@example.test");
    await expectCalendarError(googleCalendarProvider.freeBusy(contextOf(ctx, connection), { from: EVENT.start, to: EVENT.end }), "token_invalid", false);
    const stored = await prisma.calendarConnection.findUniqueOrThrow({ where: { id: connection.id } });
    expect(stored.status).toBe("ERROR");
    expect(stored.lastError).toMatch(/neu verbinden/);
    expect(stored.lastError).not.toContain("widerrufener-token");
  });

  it("erneuert einen abgelehnten Zugriffstoken einmal und wiederholt den Aufruf", async () => {
    const { ctx } = await createTestOrganization();
    const connection = await liveConnection(ctx, "GOOGLE", google.refreshToken, "mia@example.test");
    await googleCalendarProvider.freeBusy(contextOf(ctx, connection), { from: EVENT.start, to: EVENT.end });
    google.issued.clear(); // Google hat den Zugriffstoken vorzeitig verworfen.
    await expect(googleCalendarProvider.freeBusy(contextOf(ctx, connection), { from: EVENT.start, to: EVENT.end })).resolves.toEqual([]);
    expect(google.tokenCalls).toBe(2);
  });
});

/* ── Outlook / Microsoft 365 ───────────────────────────────────────────── */

describe("Outlook / Microsoft 365", () => {
  it("speichert den bei jeder Erneuerung neuen Refresh-Token sofort verschlüsselt", async () => {
    const { ctx } = await createTestOrganization();
    const connection = await liveConnection(ctx, "MICROSOFT", microsoft.currentRefresh, "cal-default");
    const range = { from: EVENT.start, to: EVENT.end };

    await microsoftCalendarProvider.freeBusy(contextOf(ctx, connection), range);
    const afterFirst = await prisma.calendarConnection.findUniqueOrThrow({ where: { id: connection.id } });
    expect(afterFirst.credentialsCipher).not.toBe(connection.credentialsCipher);
    expect(afterFirst.credentialsCipher).not.toContain(microsoft.currentRefresh);
    expect(decryptSecret(afterFirst.credentialsCipher!)).toBe(microsoft.currentRefresh);

    // Neuer Prozess ohne Zwischenspeicher: Nur der rotierte Token ist noch gültig.
    resetCalendarTokenCache();
    await microsoftCalendarProvider.freeBusy(contextOf(ctx, connection), range);
    const afterSecond = await prisma.calendarConnection.findUniqueOrThrow({ where: { id: connection.id } });
    expect(decryptSecret(afterSecond.credentialsCipher!)).toBe(microsoft.currentRefresh);
    expect(microsoft.tokenCalls).toBe(2);
  });

  it("schreibt keinen Refresh-Token zurück, wenn während der Erneuerung getrennt wurde", async () => {
    const { ctx } = await createTestOrganization();
    const connection = await liveConnection(ctx, "MICROSOFT", microsoft.currentRefresh, "cal-default");
    const loaded = await calendarProviderFor(ctx.organizationId, connection.id);
    microsoft.beforeRefresh = async () => {
      await disconnectCalendar(ctx, connection.id);
    };
    await expectCalendarError(loaded.provider.freeBusy(loaded.ctx, { from: EVENT.start, to: EVENT.end }), "not_configured");
    const stored = await prisma.calendarConnection.findUniqueOrThrow({ where: { id: connection.id } });
    expect(stored.status).toBe("DISCONNECTED");
    expect(stored.credentialsCipher).toBeNull();
    expect(calls.some((call) => call.url.pathname.endsWith("/calendarView"))).toBe(false);
  });

  it("folgt @odata.nextLink und ignoriert abgesagte, freie und „woanders tätig“-Einträge", async () => {
    const { ctx } = await createTestOrganization();
    const connection = await liveConnection(ctx, "MICROSOFT", microsoft.currentRefresh, "cal-default");
    const at = (hour: number) => ({ dateTime: `2026-12-08T${String(hour).padStart(2, "0")}:00:00.0000000`, timeZone: "UTC" });
    microsoft.pages = [
      [
        { start: at(8), end: at(9), showAs: "busy", isCancelled: false },
        { start: at(9), end: at(10), showAs: "busy", isCancelled: true },
        { start: at(10), end: at(11), showAs: "free", isCancelled: false },
        { start: at(11), end: at(12), showAs: "workingElsewhere", isCancelled: false },
      ],
      [
        { start: at(13), end: at(14), showAs: "tentative", isCancelled: false },
        { start: { dateTime: "2026-12-08T15:00:00+01:00", timeZone: "UTC" }, end: { dateTime: "2026-12-08T16:00:00+01:00", timeZone: "UTC" }, showAs: "oof" },
      ],
    ];

    const busy = await microsoftCalendarProvider.freeBusy(contextOf(ctx, connection), {
      from: "2026-12-08T00:00:00.000Z",
      to: "2026-12-09T00:00:00.000Z",
    });
    expect(busy).toEqual([
      { start: "2026-12-08T08:00:00.000Z", end: "2026-12-08T09:00:00.000Z" },
      { start: "2026-12-08T13:00:00.000Z", end: "2026-12-08T14:00:00.000Z" },
      { start: "2026-12-08T14:00:00.000Z", end: "2026-12-08T15:00:00.000Z" },
    ]);

    const views = calls.filter((call) => call.url.pathname.endsWith("/calendarView"));
    expect(views).toHaveLength(2);
    expect(views[0].url.pathname).toBe("/v1.0/me/calendars/cal-default/calendarView");
    expect(views[0].url.searchParams.get("startDateTime")).toBe("2026-12-08T00:00:00.000Z");
    expect(views[0].url.searchParams.get("endDateTime")).toBe("2026-12-09T00:00:00.000Z");
    expect(views[0].url.searchParams.get("$select")).toBe("start,end,showAs,isCancelled");
    expect(views[0].url.searchParams.get("$top")).toBe("200");
    for (const view of views) expect(view.headers.get("prefer")).toBe('outlook.timezone="UTC"');
  });

  it("verfolgt höchstens 20 Seiten und nie eine fremde Adresse", async () => {
    const { ctx } = await createTestOrganization();
    const connection = await liveConnection(ctx, "MICROSOFT", microsoft.currentRefresh, "cal-default");
    microsoft.pages = [[]];
    microsoft.endlessPages = true;
    await expectCalendarError(microsoftCalendarProvider.freeBusy(contextOf(ctx, connection), { from: EVENT.start, to: EVENT.end }), "calendar_unavailable");
    expect(calls.filter((call) => call.url.pathname.endsWith("/calendarView"))).toHaveLength(20);

    calls = [];
    microsoft.foreignNextLink = true;
    await expectCalendarError(microsoftCalendarProvider.freeBusy(contextOf(ctx, connection), { from: EVENT.start, to: EVENT.end }), "calendar_unavailable");
    expect(calls.some((call) => call.url.host === "evil.test")).toBe(false);
  });

  it("legt Termine mit transactionId im UUID-Format an — ohne doppelten Termin bei Wiederholung", async () => {
    const { ctx } = await createTestOrganization();
    const connection = await liveConnection(ctx, "MICROSOFT", microsoft.currentRefresh, "cal-default");
    const hex = sha256(EVENT.idempotencyKey);
    const transactionId = microsoftTransactionId(EVENT.idempotencyKey);
    expect(transactionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(transactionId.replace(/-/g, "")).toBe(hex.slice(0, 32));

    const first = await microsoftCalendarProvider.createEvent(contextOf(ctx, connection), EVENT);
    const second = await microsoftCalendarProvider.createEvent(contextOf(ctx, connection), EVENT);
    expect(second.externalEventId).toBe(first.externalEventId);
    expect(microsoft.events.size).toBe(1);

    const post = calls.find((call) => call.method === "POST" && call.url.origin === MS_GRAPH)!;
    expect(post.url.pathname).toBe("/v1.0/me/calendars/cal-default/events");
    expect(JSON.parse(post.body)).toEqual({
      subject: EVENT.summary,
      body: { contentType: "text", content: EVENT.description },
      start: { dateTime: "2026-12-08T09:00:00", timeZone: "UTC" },
      end: { dateTime: "2026-12-08T09:30:00", timeZone: "UTC" },
      attendees: [{ emailAddress: { address: EVENT.attendeeEmail }, type: "required" }],
      transactionId,
      allowNewTimeProposals: false,
    });
  });

  it("sagt Termine per DELETE ab; 404 gilt als bereits gelöscht", async () => {
    const { ctx } = await createTestOrganization();
    const connection = await liveConnection(ctx, "MICROSOFT", microsoft.currentRefresh, "cal-default");
    const { externalEventId } = await microsoftCalendarProvider.createEvent(contextOf(ctx, connection), EVENT);
    await microsoftCalendarProvider.cancelEvent(contextOf(ctx, connection), { externalEventId });
    expect(calls.some((call) => call.method === "DELETE" && call.url.pathname === `/v1.0/me/events/${externalEventId}`)).toBe(true);
    expect(microsoft.events.size).toBe(0);
    await expect(microsoftCalendarProvider.cancelEvent(contextOf(ctx, connection), { externalEventId })).resolves.toBeUndefined();
  });
});

/* ── Testkalender ──────────────────────────────────────────────────────── */

describe("Testkalender", () => {
  it("meldet als belegt nur gebuchte, nicht gelöschte Termine dieser Verbindung", async () => {
    const { ctx } = await createTestOrganization();
    const other = await createTestOrganization();
    const sandbox = await createSandboxCalendar(ctx);
    const secondConnection = await prisma.calendarConnection.create({
      data: { organizationId: ctx.organizationId, provider: "SANDBOX", status: "CONNECTED", calendarId: "sandbox" },
    });
    const meeting = (organizationId: string, connectionId: string, start: string, end: string, extra: Record<string, unknown> = {}) =>
      prisma.meeting.create({
        data: { organizationId, title: "Termin", startAt: new Date(start), endAt: new Date(end), calendarConnectionId: connectionId, ...extra },
      });
    await meeting(ctx.organizationId, sandbox.id, "2026-12-08T09:00:00Z", "2026-12-08T09:30:00Z");
    await meeting(ctx.organizationId, sandbox.id, "2026-12-08T07:30:00Z", "2026-12-08T08:15:00Z"); // ragt in den Zeitraum
    await meeting(ctx.organizationId, sandbox.id, "2026-12-08T10:00:00Z", "2026-12-08T10:30:00Z", { status: "CANCELLED" });
    await meeting(ctx.organizationId, sandbox.id, "2026-12-08T11:00:00Z", "2026-12-08T11:30:00Z", { deletedAt: new Date() });
    await meeting(ctx.organizationId, sandbox.id, "2026-12-08T12:00:00Z", "2026-12-08T12:30:00Z", { status: "RESCHEDULED" });
    await meeting(ctx.organizationId, sandbox.id, "2026-12-09T09:00:00Z", "2026-12-09T09:30:00Z"); // außerhalb
    await meeting(ctx.organizationId, secondConnection.id, "2026-12-08T13:00:00Z", "2026-12-08T13:30:00Z");
    await meeting(other.ctx.organizationId, sandbox.id, "2026-12-08T14:00:00Z", "2026-12-08T14:30:00Z");

    const { provider, ctx: calendarCtx, connection } = await calendarProviderFor(ctx.organizationId, sandbox.id);
    expect(provider).toBe(sandboxCalendarProvider);
    expect(connection.provider).toBe("SANDBOX");
    const busy = await provider.freeBusy(calendarCtx, { from: "2026-12-08T08:00:00.000Z", to: "2026-12-09T00:00:00.000Z" });
    expect(busy).toEqual([
      { start: "2026-12-08T07:30:00.000Z", end: "2026-12-08T08:15:00.000Z" },
      { start: "2026-12-08T09:00:00.000Z", end: "2026-12-08T09:30:00.000Z" },
    ]);
  });

  it("liefert eine deterministische Termin-ID und ruft nichts nach draußen auf", async () => {
    const { ctx } = await createTestOrganization();
    const sandbox = await createSandboxCalendar(ctx);
    const { provider, ctx: calendarCtx } = await calendarProviderFor(ctx.organizationId, sandbox.id);
    const created = await provider.createEvent(calendarCtx, EVENT);
    expect(created.externalEventId).toBe(`sandbox_${sha256(EVENT.idempotencyKey).slice(0, 24)}`);
    expect(sandboxEventId(EVENT.idempotencyKey)).toBe(created.externalEventId);
    expect((await provider.createEvent(calendarCtx, EVENT)).externalEventId).toBe(created.externalEventId);
    await expect(provider.cancelEvent(calendarCtx, { externalEventId: created.externalEventId })).resolves.toBeUndefined();
    expect(calls).toHaveLength(0);
  });
});

/* ── calendarProviderFor ───────────────────────────────────────────────── */

describe("calendarProviderFor", () => {
  it("liefert die passende Umsetzung nur für verbundene Kalender des eigenen Mandanten", async () => {
    const { ctx } = await createTestOrganization();
    const other = await createTestOrganization();
    const googleConnection = await liveConnection(ctx, "GOOGLE", google.refreshToken, "mia@example.test");
    const loaded = await calendarProviderFor(ctx.organizationId, googleConnection.id);
    expect(loaded.provider).toBe(googleCalendarProvider);
    expect(loaded.ctx).toEqual({ organizationId: ctx.organizationId, connectionId: googleConnection.id, provider: "GOOGLE" });
    expect(loaded.connection).toEqual({
      id: googleConnection.id,
      provider: "GOOGLE",
      calendarId: "mia@example.test",
      calendarName: "Kalender",
      accountLabel: "mia@example.test",
    });
    expect(JSON.stringify(loaded)).not.toContain(googleConnection.credentialsCipher!);

    await expectCalendarError(calendarProviderFor(other.ctx.organizationId, googleConnection.id), "not_configured");
    await expectCalendarError(calendarProviderFor(ctx.organizationId, "gibt-es-nicht"), "not_configured");

    const withoutCalendar = await prisma.calendarConnection.create({
      data: { organizationId: ctx.organizationId, provider: "MICROSOFT", status: "CONNECTED", credentialsCipher: encryptSecret("x") },
    });
    await expectCalendarError(calendarProviderFor(ctx.organizationId, withoutCalendar.id), "not_configured");

    delete process.env.GOOGLE_OAUTH_CLIENT_SECRET;
    await expectCalendarError(calendarProviderFor(ctx.organizationId, googleConnection.id), "not_configured");
    process.env.GOOGLE_OAUTH_CLIENT_SECRET = ENV.GOOGLE_OAUTH_CLIENT_SECRET;

    await prisma.calendarConnection.update({ where: { id: googleConnection.id }, data: { status: "ERROR" } });
    await expectCalendarError(calendarProviderFor(ctx.organizationId, googleConnection.id), "not_configured");
  });
});

/* ── OAuth ─────────────────────────────────────────────────────────────── */

function callbackRequest(slug: "google_calendar" | "microsoft_calendar", params: Record<string, string>) {
  return new NextRequest(`${APP_URL}/api/integrations/${slug}/callback?${new URLSearchParams(params).toString()}`);
}

function location(response: Response): URL {
  return new URL(response.headers.get("location") ?? "");
}

describe("Kalender per OAuth verbinden", () => {
  it("leitet zu Google mit den nötigen Berechtigungen und einem signierten state", async () => {
    const { ctx } = await createTestOrganization();
    session.actor = ctx;
    const response = await googleStart();
    expect(response.status).toBe(303);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const target = location(response);
    expect(`${target.origin}${target.pathname}`).toBe(`${GOOGLE_ACCOUNTS}/o/oauth2/v2/auth`);
    expect(target.searchParams.get("client_id")).toBe("google-client");
    expect(target.searchParams.get("redirect_uri")).toBe(`${APP_URL}/api/integrations/google_calendar/callback`);
    expect(target.searchParams.get("response_type")).toBe("code");
    expect(target.searchParams.get("scope")?.split(" ").sort()).toEqual([
      "https://www.googleapis.com/auth/calendar.events",
      "https://www.googleapis.com/auth/calendar.readonly",
    ]);
    expect(target.searchParams.get("access_type")).toBe("offline");
    expect(target.searchParams.get("prompt")).toBe("consent");
    expect(target.searchParams.get("include_granted_scopes")).toBe("true");
    expect(verifyCalendarState(target.searchParams.get("state"), { organizationId: ctx.organizationId, userId: ctx.userId, provider: "GOOGLE" })).toBe("ok");
  });

  it("leitet zu Microsoft mit offline_access, User.Read und Calendars.ReadWrite", async () => {
    const { ctx } = await createTestOrganization();
    session.actor = ctx;
    const target = location(await microsoftStart());
    expect(`${target.origin}${target.pathname}`).toBe(`${MS_LOGIN}/common/oauth2/v2.0/authorize`);
    expect(target.searchParams.get("scope")).toBe("offline_access User.Read Calendars.ReadWrite");
    expect(target.searchParams.get("response_mode")).toBe("query");
    expect(target.searchParams.get("prompt")).toBe("select_account");
    expect(target.searchParams.get("redirect_uri")).toBe(`${APP_URL}/api/integrations/microsoft_calendar/callback`);
  });

  it("schickt ohne App-Konfiguration oder ohne Recht zurück auf die Einstellungsseite", async () => {
    const { ctx } = await createTestOrganization();
    session.actor = ctx;
    delete process.env.GOOGLE_OAUTH_CLIENT_ID;
    const target = location(await googleStart());
    expect(target.pathname).toBe("/settings/integrations/calendar");
    expect(target.searchParams.get("connect")).toBe("failed");
    expect(target.searchParams.get("reason")).toBe("not_configured");

    process.env.GOOGLE_OAUTH_CLIENT_ID = ENV.GOOGLE_OAUTH_CLIENT_ID;
    const sales = await addMember(ctx, "SALES");
    session.actor = sales.ctx;
    expect(location(await googleStart()).searchParams.get("reason")).toBe("permission");

    session.actor = null;
    expect(location(await googleStart()).pathname).toBe("/login");
  });

  it("speichert beim Rückruf nur den verschlüsselten Refresh-Token und gibt ihn nie heraus", async () => {
    const { ctx } = await createTestOrganization();
    session.actor = ctx;
    const state = signCalendarState({ organizationId: ctx.organizationId, userId: ctx.userId, provider: "GOOGLE" });
    const response = await googleCallback(callbackRequest("google_calendar", { code: "google-code", state }));

    expect(response.status).toBe(303);
    const target = location(response);
    expect(target.pathname).toBe("/settings/integrations/calendar");
    expect(target.searchParams.get("connect")).toBe("ok");
    expect(target.searchParams.get("provider")).toBe("google_calendar");
    const raw = `${response.headers.get("location")} ${await response.text()}`;
    expect(raw).not.toContain(google.refreshToken);
    expect(raw).not.toMatch(/g-access-/);

    const [connection] = await prisma.calendarConnection.findMany({ where: { organizationId: ctx.organizationId } });
    expect(connection).toMatchObject({
      provider: "GOOGLE",
      status: "CONNECTED",
      accountLabel: "mia@example.test",
      calendarId: "mia@example.test",
      calendarName: "mia@example.test",
      connectedById: ctx.userId,
    });
    expect(connection.credentialsCipher).not.toContain(google.refreshToken);
    expect(decryptSecret(connection.credentialsCipher!)).toBe(google.refreshToken);

    // Weder Einstellungen noch Protokoll enthalten Token oder Chiffrat.
    const settings = JSON.stringify(await getCalendarSettings(ctx));
    const audit = JSON.stringify(await prisma.auditLog.findMany({ where: { organizationId: ctx.organizationId } }));
    for (const text of [settings, audit]) {
      expect(text).not.toContain(google.refreshToken);
      expect(text).not.toContain(connection.credentialsCipher!);
      expect(text).not.toMatch(/g-access-/);
    }
    expect(audit).toContain("setter.calendar.connected");

    // Die Anfrage an Google ging mit Code und Weiterleitungs-URI, ohne Token in der Adresse.
    const exchange = calls.find((call) => call.url.origin === GOOGLE_OAUTH)!;
    expect(exchange.url.search).toBe("");
    expect(new URLSearchParams(exchange.body).get("grant_type")).toBe("authorization_code");
  });

  it("verbindet Outlook mit der E-Mail aus /me und wählt den Standardkalender vor; erneutes Verbinden legt nichts doppelt an", async () => {
    const { ctx } = await createTestOrganization();
    session.actor = ctx;
    const state = () => signCalendarState({ organizationId: ctx.organizationId, userId: ctx.userId, provider: "MICROSOFT" });
    const first = location(await microsoftCallback(callbackRequest("microsoft_calendar", { code: "ms-code", state: state() })));
    expect(first.searchParams.get("connect")).toBe("ok");

    const [connection] = await prisma.calendarConnection.findMany({ where: { organizationId: ctx.organizationId } });
    expect(connection).toMatchObject({ provider: "MICROSOFT", accountLabel: "max@contoso.test", calendarId: "cal-default", calendarName: "Kalender" });
    expect(decryptSecret(connection.credentialsCipher!)).toBe(microsoft.currentRefresh);

    await selectCalendar(ctx, connection.id, { calendarId: "cal-projekt" });
    microsoft.me = { mail: null, userPrincipalName: "max@contoso.test" };
    await microsoftCallback(callbackRequest("microsoft_calendar", { code: "ms-code", state: state() }));
    const all = await prisma.calendarConnection.findMany({ where: { organizationId: ctx.organizationId } });
    expect(all).toHaveLength(1);
    expect(all[0].calendarId).toBe("cal-projekt");
  });

  it("lehnt manipulierte, abgelaufene und fremde state-Werte ab, ohne den Code einzutauschen", async () => {
    const { ctx } = await createTestOrganization();
    const colleague = await addMember(ctx, "ADMIN");
    session.actor = ctx;
    const base = { organizationId: ctx.organizationId, userId: ctx.userId, provider: "GOOGLE" as const };
    const valid = signCalendarState(base);
    const [payload, signature] = valid.split(".");
    const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>;
    const forgedPayload = Buffer.from(JSON.stringify({ ...decoded, u: colleague.user.id }), "utf8").toString("base64url");

    const cases: [string, string][] = [
      [`${forgedPayload}.${signature}`, "state"],
      [`${payload}.${signature.slice(0, -2)}xx`, "state"],
      [`${payload}.${signature}.extra`, "state"],
      ["kein-state", "state"],
      [signCalendarState(base, Date.now() - 11 * 60_000), "state"],
      [signCalendarState({ ...base, provider: "MICROSOFT" }), "state"],
      [signCalendarState({ ...base, userId: colleague.user.id }), "session"],
    ];
    for (const [state, reason] of cases) {
      const target = location(await googleCallback(callbackRequest("google_calendar", { code: "google-code", state })));
      expect(target.searchParams.get("connect")).toBe("failed");
      expect(target.searchParams.get("reason")).toBe(reason);
    }
    expect(calls.filter((call) => call.url.origin === GOOGLE_OAUTH)).toHaveLength(0);
    expect(await prisma.calendarConnection.count({ where: { organizationId: ctx.organizationId } })).toBe(0);

    // Ohne Sitzung gibt es keine Verbindung — auch nicht mit gültigem state.
    session.actor = null;
    expect(location(await googleCallback(callbackRequest("google_calendar", { code: "google-code", state: valid }))).searchParams.get("reason")).toBe("session");
  });

  it("meldet Abbruch, fehlende Berechtigungen und fehlendes Recht mit Grund", async () => {
    const { ctx } = await createTestOrganization();
    const state = signCalendarState({ organizationId: ctx.organizationId, userId: ctx.userId, provider: "GOOGLE" });

    expect(await completeCalendarOAuth(ctx, "GOOGLE", { error: "access_denied", state })).toEqual({ ok: false, reason: "cancelled" });

    google.grantedScope = "https://www.googleapis.com/auth/calendar.readonly";
    expect(await completeCalendarOAuth(ctx, "GOOGLE", { code: "google-code", state })).toEqual({ ok: false, reason: "scopes" });

    google.grantedScope = "https://www.googleapis.com/auth/calendar";
    microsoft.grantedScope = "https://graph.microsoft.com/User.Read";
    const msState = signCalendarState({ organizationId: ctx.organizationId, userId: ctx.userId, provider: "MICROSOFT" });
    expect(await completeCalendarOAuth(ctx, "MICROSOFT", { code: "ms-code", state: msState })).toEqual({ ok: false, reason: "scopes" });

    expect(await completeCalendarOAuth(ctx, "GOOGLE", { code: "falscher-code", state })).toEqual({ ok: false, reason: "token_exchange" });
    expect(await prisma.calendarConnection.count({ where: { organizationId: ctx.organizationId } })).toBe(0);

    const viewer = await addMember(ctx, "USER");
    const viewerState = signCalendarState({ organizationId: ctx.organizationId, userId: viewer.user.id, provider: "GOOGLE" });
    expect(await completeCalendarOAuth(viewer.ctx, "GOOGLE", { code: "google-code", state: viewerState })).toEqual({ ok: false, reason: "permission" });

    // Vollzugriff auf den Kalender deckt beide Berechtigungen ab.
    expect(await completeCalendarOAuth(ctx, "GOOGLE", { code: "google-code", state })).toMatchObject({ ok: true });
  });
});

/* ── Einstellungen und Rechte ──────────────────────────────────────────── */

describe("Kalender-Einstellungen", () => {
  it("listet beschreibbare Outlook-Kalender mit dem Standardkalender zuerst und wählt nur aus diesen", async () => {
    const { ctx } = await createTestOrganization();
    const connection = await liveConnection(ctx, "MICROSOFT", microsoft.currentRefresh, "cal-default");
    const calendars = await listWritableCalendars(ctx, connection.id);
    expect(calendars).toEqual([
      { id: "cal-default", name: "Kalender", label: "Kalender (Standardkalender)", primary: true },
      { id: "cal-projekt", name: "Projekt", label: "Projekt", primary: false },
    ]);
    expect(calls.find((call) => call.url.pathname === "/v1.0/me/calendars")?.url.searchParams.get("$select")).toBe("id,name,canEdit,isDefaultCalendar");

    await expect(selectCalendar(ctx, connection.id, { calendarId: "cal-geburtstage" })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(await selectCalendar(ctx, connection.id, { calendarId: "cal-projekt" })).toEqual({
      id: connection.id,
      calendarId: "cal-projekt",
      calendarName: "Projekt",
    });
  });

  it("listet bei Google nur Kalender mit Schreibrecht, den Hauptkalender zuerst", async () => {
    const { ctx } = await createTestOrganization();
    const connection = await liveConnection(ctx, "GOOGLE", google.refreshToken, "mia@example.test");
    const calendars = await listWritableCalendars(ctx, connection.id);
    expect(calendars.map((calendar) => calendar.label)).toEqual(["mia@example.test (Hauptkalender)", "Team"]);
    const request = calls.find((call) => call.url.pathname === "/calendar/v3/users/me/calendarList")!;
    expect(request.url.searchParams.get("minAccessRole")).toBe("writer");
    expect(request.url.searchParams.get("maxResults")).toBe("250");
  });

  it("legt den Testkalender einmal an und trennt Verbindungen samt Zugangsdaten", async () => {
    const { ctx } = await createTestOrganization();
    const created = await createSandboxCalendar(ctx);
    expect(created.created).toBe(true);
    expect(await createSandboxCalendar(ctx)).toEqual({ id: created.id, created: false });
    const [sandbox] = await listCalendarConnections(ctx);
    expect(sandbox).toMatchObject({ provider: "SANDBOX", isSandbox: true, calendarName: "Testkalender – kein echter Termin", status: "CONNECTED" });

    const live = await liveConnection(ctx, "GOOGLE", google.refreshToken, "mia@example.test");
    await disconnectCalendar(ctx, live.id);
    const stored = await prisma.calendarConnection.findUniqueOrThrow({ where: { id: live.id } });
    expect(stored.status).toBe("DISCONNECTED");
    expect(stored.credentialsCipher).toBeNull();
    expect((await listCalendarConnections(ctx)).map((connection) => connection.id)).toEqual([created.id]);
    expect((await listCalendarConnections(ctx, { includeDisconnected: true })).map((connection) => connection.id)).toContain(live.id);
    await expectCalendarError(calendarProviderFor(ctx.organizationId, live.id), "not_configured");
  });

  it("prüft Rechte: lesen mit setter.read, verbinden, wählen und trennen nur mit setter.manage", async () => {
    const { ctx } = await createTestOrganization();
    const connection = await liveConnection(ctx, "MICROSOFT", microsoft.currentRefresh, "cal-default");
    const viewer = await addMember(ctx, "USER");
    const manager = await addMember(ctx, "MANAGER");

    await expect(getCalendarSettings(viewer.ctx)).resolves.toMatchObject({ connections: [{ id: connection.id }] });
    await expect(listWritableCalendars(viewer.ctx, connection.id)).resolves.toHaveLength(2);
    await expect(createSandboxCalendar(viewer.ctx)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(selectCalendar(viewer.ctx, connection.id, { calendarId: "cal-projekt" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(disconnectCalendar(viewer.ctx, connection.id)).rejects.toMatchObject({ code: "FORBIDDEN" });

    await expect(createSandboxCalendar(manager.ctx)).resolves.toMatchObject({ created: true });

    // Fremde Mandanten sehen die Verbindung nicht.
    const other = await createTestOrganization();
    await expect(listWritableCalendars(other.ctx, connection.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(selectCalendar(other.ctx, connection.id, { calendarId: "cal-projekt" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(disconnectCalendar(other.ctx, connection.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await prisma.calendarConnection.findUniqueOrThrow({ where: { id: connection.id } })).status).toBe("CONNECTED");
  });

  it("zeigt fehlende Server-Konfiguration und die Weiterleitungs-URIs", async () => {
    const { ctx } = await createTestOrganization();
    delete process.env.MICROSOFT_CLIENT_SECRET;
    const settings = await getCalendarSettings(ctx);
    expect(settings.setup.google).toEqual({ missing: [], redirectUri: `${APP_URL}/api/integrations/google_calendar/callback` });
    expect(settings.setup.microsoft).toEqual({
      missing: ["MICROSOFT_CLIENT_SECRET"],
      redirectUri: `${APP_URL}/api/integrations/microsoft_calendar/callback`,
      tenant: "common",
    });
  });
});
