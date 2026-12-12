import { createHmac, randomInt, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { buildCustomRoute } from "next/dist/lib/build-custom-route";
import { prisma } from "@/lib/db";
import { hashToken } from "@/lib/crypto";
import { resetRateLimits } from "@/lib/api/rate-limit";
import type { ActorContext } from "@/lib/context";

/** Sitzungs-Cookies für die Route-Handler — `next/headers` gibt es außerhalb von Next nicht. */
const cookieJar = vi.hoisted(() => new Map<string, string>());
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (cookieJar.has(name) ? { name, value: cookieJar.get(name) as string } : undefined),
    set: () => undefined,
    delete: () => undefined,
  }),
  headers: async () => new Headers(),
}));

import {
  activeWaConnection,
  completeWhatsAppSignup,
  connectOwnNumber,
  refreshExpiringWhatsAppTokens,
  createSandboxConnection,
  disconnectWaConnection,
  getWhatsAppSettings,
  listWaConnections,
  liveAdapterReady,
  waCredentials,
} from "@/server/setter/whatsapp/connections";
import { createSignupState, verifySignupState } from "@/server/setter/whatsapp/signup-state";
import { GET as signupPage, POST as signupSubmit } from "@/app/api/integrations/whatsapp/signup/route";
import { GET as signupStart } from "@/app/api/integrations/whatsapp/signup/start/route";
import { POST as ownNumberRoute } from "@/app/api/v1/settings/setter/whatsapp/own-number/route";
import nextConfig from "../next.config";
import { addMember, createTestOrganization } from "./setup/factories";

/**
 * WhatsApp Embedded Signup (Leitfaden §11.2, §12, §14): Meta Graph ist
 * nachgebildet — kein Test erreicht echte Dienste.
 */
const APP_ID = "4711000";
const APP_SECRET = "app-geheimnis-nur-im-test";
const GRAPH_HOST = "graph.meta.test";
const ENV_KEYS = [
  "META_APP_ID",
  "META_APP_SECRET",
  "META_WEBHOOK_VERIFY_TOKEN",
  "META_GRAPH_BASE_URL",
  "META_GRAPH_VERSION",
  "WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID",
];

type PhoneNumber = {
  id: string;
  display_phone_number: string;
  verified_name: string;
  quality_rating: string;
  status: string;
  name_status: string;
  code_verification_status: string;
};

type Fake = {
  token: string;
  scopes: string[];
  granted: string[];
  wabaId: string;
  numbers: PhoneNumber[];
  businessVerification: string;
  registerFails: boolean;
  unsubscribeStatus: number;
  /** Ablauf des Tokens in Sekunden seit 1970; 0 = läuft nie ab. */
  expiresAt: number;
  refreshFails: boolean;
};

type Call = { method: string; path: string; url: URL; body: string; authorization: string | null };

let fake: Fake;
let calls: Call[] = [];

function digits(length = 15): string {
  return `${randomInt(1, 10)}${Array.from({ length: length - 1 }, () => randomInt(0, 10)).join("")}`;
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function number(overrides: Partial<PhoneNumber> = {}): PhoneNumber {
  return {
    id: digits(),
    display_phone_number: "+49 151 23456789",
    verified_name: "OKUN Systems",
    quality_rating: "GREEN",
    status: "PENDING",
    name_status: "APPROVED",
    code_verification_status: "VERIFIED",
    ...overrides,
  };
}

/** Ein frisches Meta-Konto: ein WABA mit einer Nummer, alle Rechte erteilt. */
function freshAccount(): Fake {
  const wabaId = digits();
  return {
    token: `KUNDEN_TOKEN_${randomUUID()}`,
    scopes: ["whatsapp_business_management", "whatsapp_business_messaging", "business_management"],
    granted: [wabaId],
    wabaId,
    numbers: [number()],
    businessVerification: "verified",
    registerFails: false,
    unsubscribeStatus: 200,
    expiresAt: 0,
    refreshFails: false,
  };
}

beforeEach(() => {
  resetRateLimits();
  cookieJar.clear();
  calls = [];
  fake = freshAccount();
  Object.assign(process.env, {
    META_APP_ID: APP_ID,
    META_APP_SECRET: APP_SECRET,
    META_WEBHOOK_VERIFY_TOKEN: "bestaetigung-123",
    META_GRAPH_BASE_URL: `http://${GRAPH_HOST}`,
    META_GRAPH_VERSION: "v27.0",
    WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID: "987654321",
  });
  vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (url.host !== GRAPH_HOST) throw new Error(`Unerwarteter Aufruf nach draußen: ${url.host}`);
    const method = init.method ?? "GET";
    const path = url.pathname.replace(/^\/v[\d.]+\//, "");
    const authorization = new Headers(init.headers).get("authorization");
    calls.push({ method, path, url, body: typeof init.body === "string" ? init.body : "", authorization });

    if (path === "oauth/access_token" && url.searchParams.get("grant_type") === "fb_exchange_token") {
      if (url.searchParams.get("fb_exchange_token") !== fake.token || fake.refreshFails) {
        return json({ error: { message: "Error validating access token: Session has expired.", code: 190 } }, 400);
      }
      fake.token = `ERNEUERT_${randomUUID()}`;
      return json({ access_token: fake.token, token_type: "bearer", expires_in: 60 * 86_400 });
    }
    if (path === "oauth/access_token") {
      return url.searchParams.get("code")?.startsWith("UNGUELTIG")
        ? json({ error: { message: "Invalid verification code format.", code: 100 } }, 400)
        : json({ access_token: fake.token, token_type: "bearer" });
    }
    if (path === "debug_token") {
      return json({
        data: {
          app_id: APP_ID,
          is_valid: url.searchParams.get("input_token") === fake.token,
          expires_at: fake.expiresAt,
          scopes: fake.scopes,
          granular_scopes: [
            { scope: "whatsapp_business_management", target_ids: fake.granted },
            { scope: "whatsapp_business_messaging", target_ids: fake.granted },
          ],
        },
      });
    }
    if (authorization !== `Bearer ${fake.token}`) return json({ error: { message: "Invalid OAuth access token.", code: 190 } }, 401);
    if (path === fake.wabaId && method === "GET") {
      return json({
        id: fake.wabaId,
        name: "OKUN Systems WABA",
        currency: "EUR",
        account_review_status: "APPROVED",
        business_verification_status: fake.businessVerification,
      });
    }
    if (path === `${fake.wabaId}/phone_numbers`) return json({ data: fake.numbers, paging: { cursors: { before: "a", after: "b" } } });
    if (path === `${fake.wabaId}/subscribed_apps`) {
      if (method === "DELETE" && fake.unsubscribeStatus !== 200) {
        return json({ error: { message: "Unsupported delete request.", code: 100 } }, fake.unsubscribeStatus);
      }
      return json({ success: true });
    }
    if (path.endsWith("/register") && fake.numbers.some((entry) => `${entry.id}/register` === path)) {
      return fake.registerFails
        ? json({ error: { message: "Two step verification PIN Mismatch", code: 133005 } }, 400)
        : json({ success: true });
    }
    return json({ error: { message: "Unknown path", code: 803 } }, 404);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const key of ENV_KEYS) delete process.env[key];
});

function signupInput(ctx: ActorContext, overrides: Partial<{ code: string; wabaId: string | null; phoneNumberId: string | null; state: string }> = {}) {
  return {
    code: `CODE-${randomUUID()}`,
    state: createSignupState(ctx),
    wabaId: fake.wabaId,
    phoneNumberId: fake.numbers[0].id,
    ...overrides,
  };
}

const called = (method: string, path: string) => calls.filter((call) => call.method === method && call.path === path);

async function connected() {
  const org = await createTestOrganization();
  const result = await completeWhatsAppSignup(org.ctx, signupInput(org.ctx));
  expect(result).toMatchObject({ ok: true });
  const connection = await prisma.waConnection.findUniqueOrThrow({ where: { phoneNumberId: fake.numbers[0].id } });
  return { ...org, result, connection };
}

/** Echte Sitzung in der Datenbank, Cookies wie im Browser. */
async function login(ctx: ActorContext) {
  const token = randomUUID();
  const csrf = randomUUID();
  await prisma.session.create({
    data: {
      tokenHash: hashToken(token),
      userId: ctx.userId,
      activeOrganizationId: ctx.organizationId,
      csrfToken: csrf,
      expiresAt: new Date(Date.now() + 60 * 60_000),
    },
  });
  cookieJar.clear();
  cookieJar.set("okun_session", token);
  cookieJar.set("okun_csrf", csrf);
  return { csrf };
}

describe("Embedded Signup: Abschluss auf dem Server", () => {
  it("speichert Token und PIN nur verschlüsselt und gibt sie nie heraus", async () => {
    const { ctx, result, connection } = await connected();
    if (!result.ok) throw new Error("erwartet: verbunden");
    expect(result).toEqual({ ok: true, connectionId: connection.id, hints: [], duplicate: false });

    expect(connection).toMatchObject({
      organizationId: ctx.organizationId,
      mode: "LIVE",
      status: "CONNECTED",
      wabaId: fake.wabaId,
      wabaName: "OKUN Systems WABA",
      displayPhoneNumber: "+49 151 23456789",
      verifiedName: "OKUN Systems",
      qualityRating: "GREEN",
      nameStatus: "APPROVED",
      numberStatus: "CONNECTED",
      businessVerified: true,
      connectedById: ctx.userId,
      lastError: null,
    });
    expect(connection.connectedAt).toBeInstanceOf(Date);

    // Verschlüsselt gespeichert: weder Token noch PIN im Klartext.
    const register = called("POST", `${fake.numbers[0].id}/register`);
    expect(register).toHaveLength(1);
    const { pin, messaging_product } = JSON.parse(register[0].body) as { pin: string; messaging_product: string };
    expect(messaging_product).toBe("whatsapp");
    expect(pin).toMatch(/^\d{6}$/);
    expect(connection.credentialsCipher).toBeTruthy();
    expect(connection.credentialsCipher).not.toContain(fake.token);
    expect(waCredentials(connection)).toEqual({ accessToken: fake.token, pin, expiresAt: null });
    expect(liveAdapterReady(connection)).toBe(true);

    // Reihenfolge und Absicherung der Aufrufe (§11.2): Tausch ohne redirect_uri, Prüfung mit App-Token.
    const exchange = called("GET", "oauth/access_token")[0];
    expect(exchange.url.searchParams.get("client_id")).toBe(APP_ID);
    expect(exchange.url.searchParams.has("redirect_uri")).toBe(false);
    expect(called("GET", "debug_token")[0].url.searchParams.get("access_token")).toBe(`${APP_ID}|${APP_SECRET}`);
    expect(called("POST", `${fake.wabaId}/subscribed_apps`)).toHaveLength(1);
    const proof = createHmac("sha256", APP_SECRET).update(fake.token).digest("hex");
    for (const call of calls.filter((entry) => entry.authorization)) {
      expect(call.authorization).toBe(`Bearer ${fake.token}`);
      expect(call.url.searchParams.get("appsecret_proof")).toBe(proof);
    }

    // Weder Liste noch Übersicht verraten Zugangsdaten.
    for (const view of [await listWaConnections(ctx), await getWhatsAppSettings(ctx)]) {
      const text = JSON.stringify(view);
      expect(text).not.toContain(fake.token);
      expect(text).not.toMatch(/"(pin|accessToken|credentialsCipher)"/);
      expect(text).not.toContain(connection.credentialsCipher as string);
    }
    const [view] = await listWaConnections(ctx);
    expect(view).toMatchObject({ id: connection.id, hasCredentials: true, liveReady: true });

    const audit = await prisma.auditLog.findFirst({ where: { organizationId: ctx.organizationId, action: "integration.connected" } });
    expect(JSON.stringify(audit)).not.toContain(fake.token);
  });

  it("lehnt ein WABA ab, das das Token nicht freigibt", async () => {
    const { ctx } = await createTestOrganization();
    const foreign = digits();
    const result = await completeWhatsAppSignup(ctx, signupInput(ctx, { wabaId: foreign }));
    expect(result).toMatchObject({ ok: false, reason: "waba_mismatch" });
    expect(calls.some((call) => call.path.startsWith(foreign))).toBe(false);
    expect(called("POST", `${fake.wabaId}/subscribed_apps`)).toHaveLength(0);
    expect(await prisma.waConnection.count({ where: { organizationId: ctx.organizationId } })).toBe(0);
  });

  it("lehnt eine Nummer ab, die nicht zum WABA gehört", async () => {
    const { ctx } = await createTestOrganization();
    const result = await completeWhatsAppSignup(ctx, signupInput(ctx, { phoneNumberId: digits() }));
    expect(result).toMatchObject({ ok: false, reason: "waba_mismatch" });
    expect(calls.some((call) => call.method === "POST")).toBe(false);
    expect(await prisma.waConnection.count({ where: { organizationId: ctx.organizationId } })).toBe(0);
  });

  it("verlangt beide WhatsApp-Berechtigungen und mindestens ein freigegebenes WABA", async () => {
    const { ctx } = await createTestOrganization();
    fake.scopes = ["whatsapp_business_management", "business_management"];
    expect(await completeWhatsAppSignup(ctx, signupInput(ctx))).toMatchObject({ ok: false, reason: "permission" });

    fake.scopes = ["whatsapp_business_management", "whatsapp_business_messaging"];
    fake.granted = [];
    expect(await completeWhatsAppSignup(ctx, signupInput(ctx))).toMatchObject({ ok: false, reason: "permission" });
    expect(calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("übernimmt fehlende Kennungen aus dem Browser nur, wenn sie eindeutig sind", async () => {
    const { ctx } = await createTestOrganization();
    const result = await completeWhatsAppSignup(ctx, signupInput(ctx, { wabaId: null, phoneNumberId: null }));
    expect(result).toMatchObject({ ok: true });
    expect(await prisma.waConnection.findUnique({ where: { phoneNumberId: fake.numbers[0].id } })).toMatchObject({
      organizationId: ctx.organizationId,
      wabaId: fake.wabaId,
    });

    fake = freshAccount();
    fake.numbers.push(number());
    const ambiguous = await completeWhatsAppSignup(ctx, signupInput(ctx, { phoneNumberId: null }));
    expect(ambiguous).toMatchObject({ ok: false, reason: "waba_mismatch" });
  });

  it("löst denselben Code nur einmal ein", async () => {
    const { ctx } = await createTestOrganization();
    const input = signupInput(ctx);
    const first = await completeWhatsAppSignup(ctx, input);
    const second = await completeWhatsAppSignup(ctx, input);
    expect(first).toMatchObject({ ok: true, duplicate: false });
    expect(second).toMatchObject({ ok: true, duplicate: true, connectionId: null });
    expect(called("GET", "oauth/access_token")).toHaveLength(1);
    expect(called("POST", `${fake.numbers[0].id}/register`)).toHaveLength(1);

    // Auch ein gescheiterter Code wird nicht erneut bei Meta eingelöst — gleichzeitig abgeschickt erst recht nicht.
    calls = [];
    const failing = signupInput(ctx, { wabaId: digits() });
    const results = await Promise.all([completeWhatsAppSignup(ctx, failing), completeWhatsAppSignup(ctx, failing)]);
    expect(results.every((entry) => !entry.ok)).toBe(true);
    expect(called("GET", "oauth/access_token")).toHaveLength(1);
    expect(await completeWhatsAppSignup(ctx, failing)).toMatchObject({ ok: false, reason: "waba_mismatch" });
    expect(called("GET", "oauth/access_token")).toHaveLength(1);
  });

  it("meldet einen ungültigen Code als Austauschfehler", async () => {
    const { ctx } = await createTestOrganization();
    const result = await completeWhatsAppSignup(ctx, signupInput(ctx, { code: `UNGUELTIG-${randomUUID()}` }));
    expect(result).toMatchObject({ ok: false, reason: "exchange" });
    expect(called("GET", "debug_token")).toHaveLength(0);
  });

  it("registriert eine schon verbundene Nummer nicht erneut", async () => {
    fake.numbers = [number({ status: "CONNECTED" })];
    const { connection, result } = await connected();
    expect(result).toMatchObject({ ok: true, hints: [] });
    expect(calls.some((call) => call.path.endsWith("/register"))).toBe(false);
    expect(connection.numberStatus).toBe("CONNECTED");
    expect(waCredentials(connection)).toEqual({ accessToken: fake.token, pin: null, expiresAt: null });
  });

  it("behält die Verbindung, wenn die Registrierung scheitert, und gibt einen Hinweis", async () => {
    fake.registerFails = true;
    const { connection, result } = await connected();
    if (!result.ok) throw new Error("erwartet: verbunden");
    expect(result.hints).toEqual([expect.stringContaining("nicht registrieren")]);
    expect(connection).toMatchObject({ status: "CONNECTED", numberStatus: "PENDING" });
    expect(connection.lastError).toContain("PIN Mismatch");
    expect(connection.lastErrorAt).toBeInstanceOf(Date);
    expect(waCredentials(connection)).toEqual({ accessToken: fake.token, pin: null, expiresAt: null });
  });

  it("weist auf niedrige Versandgrenzen ohne Unternehmensverifizierung hin", async () => {
    fake.businessVerification = "not_verified";
    const { connection, result } = await connected();
    if (!result.ok) throw new Error("erwartet: verbunden");
    expect(result.hints).toEqual([expect.stringContaining("niedrige Versandgrenzen")]);
    expect(connection.businessVerified).toBe(false);
  });

  it("weist einen state ab, der nicht zur Sitzung passt, ohne Meta zu fragen", async () => {
    const owner = await createTestOrganization();
    const stranger = await createTestOrganization();
    const colleague = await addMember(owner.ctx, "ADMIN");
    const state = createSignupState(owner.ctx);

    expect(await completeWhatsAppSignup(stranger.ctx, signupInput(stranger.ctx, { state }))).toMatchObject({ ok: false, reason: "session" });
    expect(await completeWhatsAppSignup(colleague.ctx, signupInput(colleague.ctx, { state }))).toMatchObject({ ok: false, reason: "session" });

    const [payload, signature] = state.split(".");
    const forged = `${Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, "base64url").toString()), userId: stranger.ctx.userId })).toString("base64url")}.${signature}`;
    expect(await completeWhatsAppSignup(stranger.ctx, signupInput(stranger.ctx, { state: forged }))).toMatchObject({ ok: false, reason: "state" });
    const expired = createSignupState(owner.ctx, Date.now() - 2 * 60 * 60_000);
    expect(verifySignupState(expired)).toBeNull();
    expect(await completeWhatsAppSignup(owner.ctx, signupInput(owner.ctx, { state: expired }))).toMatchObject({ ok: false, reason: "state" });
    expect(calls).toHaveLength(0);
  });

  it("verlangt das Recht, den Setter zu verwalten", async () => {
    const owner = await createTestOrganization();
    const sales = await addMember(owner.ctx, "SALES");
    await expect(completeWhatsAppSignup(sales.ctx, signupInput(sales.ctx))).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(createSandboxConnection(sales.ctx)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(listWaConnections(sales.ctx)).resolves.toEqual([]);
  });

  it("meldet ohne App-Konfiguration not_configured", async () => {
    const { ctx } = await createTestOrganization();
    delete process.env.META_APP_SECRET;
    expect(await completeWhatsAppSignup(ctx, signupInput(ctx))).toMatchObject({ ok: false, reason: "not_configured" });
    expect(calls).toHaveLength(0);
  });

  it("gibt eine Nummer nicht an einen zweiten Arbeitsbereich — nach dem Trennen schon", async () => {
    const first = await connected();
    const second = await createTestOrganization();
    calls = [];
    expect(await completeWhatsAppSignup(second.ctx, signupInput(second.ctx))).toMatchObject({ ok: false, reason: "taken" });
    expect(calls.some((call) => call.method === "POST")).toBe(false);

    await disconnectWaConnection(first.ctx, first.connection.id);
    const again = await completeWhatsAppSignup(second.ctx, signupInput(second.ctx));
    expect(again).toMatchObject({ ok: true });
    expect(await prisma.waConnection.findUnique({ where: { phoneNumberId: fake.numbers[0].id } })).toMatchObject({
      organizationId: second.ctx.organizationId,
      status: "CONNECTED",
    });
    expect(await prisma.waConnection.findUnique({ where: { id: first.connection.id } })).toMatchObject({
      status: "DISCONNECTED",
      phoneNumberId: null,
    });
  });

  it("verbindet dieselbe Nummer im selben Arbeitsbereich erneut, ohne Dublette", async () => {
    const { ctx, connection } = await connected();
    await disconnectWaConnection(ctx, connection.id);
    fake.token = `KUNDEN_TOKEN_${randomUUID()}`;
    const again = await completeWhatsAppSignup(ctx, signupInput(ctx));
    expect(again).toMatchObject({ ok: true, connectionId: connection.id });
    const reloaded = await prisma.waConnection.findUniqueOrThrow({ where: { id: connection.id } });
    expect(reloaded).toMatchObject({ status: "CONNECTED", disconnectedAt: null });
    expect(waCredentials(reloaded).accessToken).toBe(fake.token);
  });
});

describe("Eigene Nummer direkt verbinden (Unternehmen, dem die App gehört)", () => {
  const ownInput = (overrides: Partial<{ wabaId: string; phoneNumberId: string; accessToken: string; pin: string }> = {}) => ({
    wabaId: fake.wabaId,
    phoneNumberId: fake.numbers[0].id,
    accessToken: fake.token,
    ...overrides,
  });

  it("prüft den Schlüssel, registriert die Nummer und speichert alles verschlüsselt — ohne Code-Tausch", async () => {
    const { ctx } = await createTestOrganization();
    const result = await connectOwnNumber(ctx, ownInput());
    expect(result).toMatchObject({ ok: true, hints: [] });
    const connection = await prisma.waConnection.findUniqueOrThrow({ where: { phoneNumberId: fake.numbers[0].id } });
    expect(connection).toMatchObject({ organizationId: ctx.organizationId, mode: "LIVE", status: "CONNECTED", wabaId: fake.wabaId, numberStatus: "CONNECTED", lastError: null });
    expect(connection.credentialsCipher).not.toContain(fake.token);
    const register = called("POST", `${fake.numbers[0].id}/register`);
    expect(register).toHaveLength(1);
    const { pin } = JSON.parse(register[0].body) as { pin: string };
    expect(waCredentials(connection)).toEqual({ accessToken: fake.token, pin, expiresAt: null });
    expect(called("GET", "oauth/access_token")).toHaveLength(0);
    expect(called("POST", `${fake.wabaId}/subscribed_apps`)).toHaveLength(1);
    expect(liveAdapterReady(connection)).toBe(true);
    const audit = await prisma.auditLog.findFirst({ where: { organizationId: ctx.organizationId, action: "integration.connected" } });
    expect(JSON.stringify(audit)).toContain("manual");
    expect(JSON.stringify(audit)).not.toContain(fake.token);
  });

  it("nimmt eine bei Meta gesetzte PIN und registriert schon verbundene Nummern nicht erneut", async () => {
    const withPin = await createTestOrganization();
    expect(await connectOwnNumber(withPin.ctx, ownInput({ pin: "246810" }))).toMatchObject({ ok: true });
    expect(JSON.parse(called("POST", `${fake.numbers[0].id}/register`)[0].body)).toMatchObject({ pin: "246810" });

    fake = freshAccount();
    fake.numbers[0].status = "CONNECTED";
    calls = [];
    const registered = await createTestOrganization();
    expect(await connectOwnNumber(registered.ctx, ownInput())).toMatchObject({ ok: true });
    expect(called("POST", `${fake.numbers[0].id}/register`)).toHaveLength(0);
  });

  it("akzeptiert Systemnutzer-Schlüssel ohne ausdrückliche WABA-Liste", async () => {
    fake.granted = [];
    const { ctx } = await createTestOrganization();
    expect(await connectOwnNumber(ctx, ownInput())).toMatchObject({ ok: true });
  });

  it("lehnt ungültige, ablaufende und unvollständige Schlüssel mit klarer Meldung ab — ohne etwas bei Meta zu ändern", async () => {
    const { ctx } = await createTestOrganization();
    const invalid = await connectOwnNumber(ctx, ownInput({ accessToken: "EAA-falscher-schluessel-0000000" }));
    expect(invalid).toMatchObject({ ok: false, reason: "permission" });
    if (invalid.ok) throw new Error("erwartet: Fehler");
    expect(invalid.message).toMatch(/ungültig oder abgelaufen/);

    fake.expiresAt = Math.floor(Date.now() / 1000) + 86_400;
    const expiring = await connectOwnNumber(ctx, ownInput());
    if (expiring.ok) throw new Error("erwartet: Fehler");
    expect(expiring.message).toMatch(/läuft schon am .* ab – vermutlich ein vorläufiger Test-Schlüssel/);
    fake.expiresAt = 0;

    fake.scopes = ["whatsapp_business_management"];
    const scopes = await connectOwnNumber(ctx, ownInput());
    if (scopes.ok) throw new Error("erwartet: Fehler");
    expect(scopes.message).toMatch(/whatsapp_business_messaging/);

    expect(calls.some((call) => call.method === "POST")).toBe(false);
    expect(await prisma.waConnection.count({ where: { organizationId: ctx.organizationId } })).toBe(0);
  });

  it("nimmt 60-Tage-Schlüssel an und erneuert sie rechtzeitig automatisch", async () => {
    fake.expiresAt = Math.floor(Date.now() / 1000) + 60 * 86_400;
    const { ctx } = await createTestOrganization();
    const result = await connectOwnNumber(ctx, ownInput());
    if (!result.ok) throw new Error(`erwartet: verbunden – ${result.message}`);
    expect(result.hints.join(" ")).toMatch(/erneuert ihn automatisch/);
    const connection = await prisma.waConnection.findUniqueOrThrow({ where: { phoneNumberId: fake.numbers[0].id } });
    const first = waCredentials(connection);
    expect(first.expiresAt).not.toBeNull();

    // Noch 50 Tage: nichts zu tun.
    expect((await refreshExpiringWhatsAppTokens()).refreshed).toBe(0);

    // 5 Tage vor Ablauf: neuer Schlüssel, neues Ablaufdatum, nur verschlüsselt gespeichert.
    const soon = new Date(new Date(first.expiresAt as string).getTime() - 5 * 86_400_000);
    const oldToken = fake.token;
    const run = await refreshExpiringWhatsAppTokens(soon);
    expect(run.refreshed).toBeGreaterThanOrEqual(1);
    const refreshCall = called("GET", "oauth/access_token").find((call) => call.url.searchParams.get("fb_exchange_token") === oldToken);
    expect(refreshCall?.url.searchParams.get("set_token_expires_in_60_days")).toBe("true");
    expect(refreshCall?.url.searchParams.get("client_id")).toBe(APP_ID);
    const updated = await prisma.waConnection.findUniqueOrThrow({ where: { id: connection.id } });
    const second = waCredentials(updated);
    expect(second.accessToken).toBe(fake.token);
    expect(second.accessToken).not.toBe(oldToken);
    expect(second.pin).toBe(first.pin);
    expect(new Date(second.expiresAt as string).getTime()).toBeGreaterThan(Date.now() + 50 * 86_400_000);
    expect(updated.credentialsCipher).not.toContain(fake.token);
    expect(updated.lastError).toBeNull();
  });

  it("schreibt einen verständlichen Hinweis an die Verbindung, wenn das Erneuern scheitert", async () => {
    fake.expiresAt = Math.floor(Date.now() / 1000) + 60 * 86_400;
    const { ctx } = await createTestOrganization();
    expect(await connectOwnNumber(ctx, ownInput())).toMatchObject({ ok: true });
    const connection = await prisma.waConnection.findUniqueOrThrow({ where: { phoneNumberId: fake.numbers[0].id } });
    fake.refreshFails = true;
    const soon = new Date(Date.now() + 56 * 86_400_000);
    const run = await refreshExpiringWhatsAppTokens(soon);
    expect(run.failed).toBeGreaterThanOrEqual(1);
    const updated = await prisma.waConnection.findUniqueOrThrow({ where: { id: connection.id } });
    expect(updated.lastError).toMatch(/ließ sich nicht automatisch erneuern/);
    expect(waCredentials(updated).accessToken).toBe(waCredentials(connection).accessToken);
  });

  it("meldet eine Telefonnummer-ID, die nicht zum WhatsApp-Konto gehört", async () => {
    const { ctx } = await createTestOrganization();
    const result = await connectOwnNumber(ctx, ownInput({ phoneNumberId: digits() }));
    if (result.ok) throw new Error("erwartet: Fehler");
    expect(result.reason).toBe("waba_mismatch");
    expect(result.message).toMatch(/gehört nicht zu dieser WhatsApp-Konto-ID/);
    expect(calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("prüft die Eingaben und verlangt das Recht, den Setter zu verwalten", async () => {
    const { ctx } = await createTestOrganization();
    await expect(connectOwnNumber(ctx, ownInput({ wabaId: "abc" }))).rejects.toThrow();
    await expect(connectOwnNumber(ctx, ownInput({ accessToken: "EAA mit leerzeichen 1234567890" }))).rejects.toThrow();
    const sales = await createTestOrganization({ role: "SALES" });
    await expect(connectOwnNumber(sales.ctx, ownInput())).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(calls).toHaveLength(0);
  });

  it("verbindet über die API mit Sitzung und CSRF und gibt den Schlüssel nie zurück", async () => {
    const { ctx } = await createTestOrganization();
    const { csrf } = await login(ctx);
    const response = await ownNumberRoute(
      new NextRequest("http://localhost:3000/api/v1/settings/setter/whatsapp/own-number", {
        method: "POST",
        body: JSON.stringify(ownInput()),
        headers: { "content-type": "application/json", origin: "http://localhost:3000", "x-okun-csrf": csrf },
      }),
      { params: Promise.resolve({}) },
    );
    const text = await response.text();
    expect(response.status).toBe(200);
    expect(JSON.parse(text)).toMatchObject({ data: { ok: true } });
    expect(text).not.toContain(fake.token);
  });
});

describe("Trennen und Testverbindung", () => {
  it("beendet das WABA-Abo und löscht die Zugangsdaten", async () => {
    const { ctx, connection } = await connected();
    calls = [];
    expect(await disconnectWaConnection(ctx, connection.id)).toEqual({ ok: true, removed: false, warning: null });

    const unsubscribe = called("DELETE", `${fake.wabaId}/subscribed_apps`);
    expect(unsubscribe).toHaveLength(1);
    expect(unsubscribe[0].authorization).toBe(`Bearer ${fake.token}`);
    const after = await prisma.waConnection.findUniqueOrThrow({ where: { id: connection.id } });
    expect(after).toMatchObject({ status: "DISCONNECTED", credentialsCipher: null });
    expect(after.disconnectedAt).toBeInstanceOf(Date);
    expect(liveAdapterReady(after)).toBe(false);
    expect(() => waCredentials(after)).toThrow();
    expect(await activeWaConnection(ctx.organizationId)).toBeNull();
  });

  it("trennt auch, wenn Meta das Abo nicht mehr kennt (404)", async () => {
    const { ctx, connection } = await connected();
    fake.unsubscribeStatus = 404;
    expect(await disconnectWaConnection(ctx, connection.id)).toEqual({ ok: true, removed: false, warning: null });

    // Andere Fehler (z. B. Token schon entzogen): trotzdem trennen, aber mit Hinweis.
    fake = freshAccount();
    fake.unsubscribeStatus = 500;
    const other = await connected();
    const result = await disconnectWaConnection(other.ctx, other.connection.id);
    expect(result.warning).toContain("Abo bei Meta");
    expect(await prisma.waConnection.findUniqueOrThrow({ where: { id: other.connection.id } })).toMatchObject({
      status: "DISCONNECTED",
      credentialsCipher: null,
    });
  });

  it("trennt nur Verbindungen des eigenen Arbeitsbereichs", async () => {
    const { connection } = await connected();
    const stranger = await createTestOrganization();
    await expect(disconnectWaConnection(stranger.ctx, connection.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await prisma.waConnection.findUniqueOrThrow({ where: { id: connection.id } })).toMatchObject({ status: "CONNECTED" });
  });

  it("legt eine Testverbindung ohne Zugangsdaten an und entfernt sie wieder", async () => {
    const { ctx } = await createTestOrganization();
    const sandbox = await createSandboxConnection(ctx);
    expect(sandbox).toMatchObject({
      mode: "SANDBOX",
      status: "CONNECTED",
      label: "Testverbindung – keine echte Zustellung",
      phoneNumberId: null,
      hasCredentials: false,
      liveReady: false,
    });
    expect((await createSandboxConnection(ctx)).id).toBe(sandbox.id);
    const stored = await prisma.waConnection.findUniqueOrThrow({ where: { id: sandbox.id } });
    expect(stored.credentialsCipher).toBeNull();
    expect(liveAdapterReady(stored)).toBe(false);
    expect((await activeWaConnection(ctx.organizationId))?.id).toBe(sandbox.id);

    expect(await disconnectWaConnection(ctx, sandbox.id)).toEqual({ ok: true, removed: true, warning: null });
    expect(await prisma.waConnection.findUnique({ where: { id: sandbox.id } })).toBeNull();
    expect(await activeWaConnection(ctx.organizationId)).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it("bevorzugt die Live-Verbindung vor der Testverbindung", async () => {
    const org = await createTestOrganization();
    const sandbox = await createSandboxConnection(org.ctx);
    expect(await completeWhatsAppSignup(org.ctx, signupInput(org.ctx))).toMatchObject({ ok: true });
    const live = await prisma.waConnection.findUniqueOrThrow({ where: { phoneNumberId: fake.numbers[0].id } });

    expect((await activeWaConnection(org.ctx.organizationId))?.id).toBe(live.id);
    const settings = await getWhatsAppSettings(org.ctx);
    expect(settings).toMatchObject({ activeConnectionId: live.id, activeMode: "LIVE", missingConfig: [], signupReady: true });
    expect(settings.connections.map((entry) => entry.mode)).toEqual(["LIVE", "SANDBOX"]);

    await disconnectWaConnection(org.ctx, live.id);
    expect((await activeWaConnection(org.ctx.organizationId))?.id).toBe(sandbox.id);
  });
});

describe("Signup-Seite und Routen", () => {
  it("liefert die Seite mit eigener CSP (Nonce), COOP, no-store und no-referrer", async () => {
    const { ctx } = await createTestOrganization();
    await login(ctx);
    const state = createSignupState(ctx);
    const request = () => new NextRequest(`http://localhost:3000/api/integrations/whatsapp/signup?state=${encodeURIComponent(state)}`);
    const response = await signupPage(request());
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(response.headers.get("cross-origin-opener-policy")).toBe("same-origin-allow-popups");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");

    const csp = response.headers.get("content-security-policy") ?? "";
    const nonce = /script-src 'nonce-([^']+)' https:\/\/connect\.facebook\.net/.exec(csp)?.[1];
    expect(nonce).toBeTruthy();
    for (const directive of [
      "default-src 'none'",
      "style-src 'unsafe-inline'",
      "img-src 'self' data: https:",
      "connect-src 'self' https://*.facebook.com https://connect.facebook.net",
      "frame-src https://*.facebook.com",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ]) {
      expect(csp).toContain(directive);
    }
    expect(csp).not.toContain("unsafe-eval");
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);

    const html = await response.text();
    // Jedes Skript trägt die Nonce; das SDK kommt von connect.facebook.net.
    const scripts = html.match(/<script\b[^>]*>/g) ?? [];
    expect(scripts).toHaveLength(2);
    for (const tag of scripts) expect(tag).toContain(`nonce="${nonce}"`);
    expect(html).toContain('src="https://connect.facebook.net/de_DE/sdk.js"');
    expect(html).toContain("WhatsApp Business verbinden");
    expect(html).toContain('"configId":"987654321"');
    expect(html).toContain(`"appId":"${APP_ID}"`);
    expect(html).toContain("WA_EMBEDDED_SIGNUP");
    expect(html).toContain("x-okun-csrf");
    expect(html).not.toContain(APP_SECRET);

    // Jede Auslieferung hat eine eigene Nonce.
    const again = await signupPage(request());
    expect(again.headers.get("content-security-policy")).not.toContain(`'nonce-${nonce}'`);
  });

  it("schickt ohne passenden state oder ohne Anmeldung zurück in die Einstellungen", async () => {
    const owner = await createTestOrganization();
    const stranger = await createTestOrganization();
    const page = (state: string) =>
      signupPage(new NextRequest(`http://localhost:3000/api/integrations/whatsapp/signup?state=${encodeURIComponent(state)}`));

    const anonymous = await page(createSignupState(owner.ctx));
    expect(anonymous.status).toBe(303);
    expect(anonymous.headers.get("location")).toBe("/settings/integrations/whatsapp?provider=whatsapp&connect=failed&reason=session");

    await login(stranger.ctx);
    const foreign = await page(createSignupState(owner.ctx));
    expect(foreign.headers.get("location")).toContain("reason=session");
    expect(foreign.headers.get("cache-control")).toBe("no-store");
    expect((await page("kaputt.signatur")).headers.get("location")).toContain("reason=state");

    delete process.env.WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID;
    expect((await page(createSignupState(stranger.ctx))).headers.get("location")).toContain("reason=not_configured");
  });

  it("erzeugt den state beim Start für die angemeldete Person", async () => {
    const { ctx } = await createTestOrganization();
    await login(ctx);
    const response = await signupStart();
    expect(response.status).toBe(303);
    const location = new URL(response.headers.get("location") ?? "", "http://localhost:3000");
    expect(location.pathname).toBe("/api/integrations/whatsapp/signup");
    expect(verifySignupState(location.searchParams.get("state"))).toMatchObject({
      organizationId: ctx.organizationId,
      userId: ctx.userId,
      provider: "whatsapp",
    });
  });

  it("schließt per POST mit Sitzung und CSRF ab und nennt nur die Rückleitung", async () => {
    const { ctx } = await createTestOrganization();
    const { csrf } = await login(ctx);
    const body = JSON.stringify(signupInput(ctx));
    const post = (headers: Record<string, string>) =>
      signupSubmit(
        new NextRequest("http://localhost:3000/api/integrations/whatsapp/signup", {
          method: "POST",
          headers: { "content-type": "application/json", origin: "http://localhost:3000", ...headers },
          body,
        }),
        { params: Promise.resolve({}) },
      );

    const withoutCsrf = await post({});
    expect(withoutCsrf.status).toBe(403);
    expect(calls).toHaveLength(0);
    expect((await post({ "x-okun-csrf": csrf, origin: "https://boese.example" })).status).toBe(403);

    const response = await post({ "x-okun-csrf": csrf });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain(fake.token);
    const { data } = JSON.parse(text) as { data: { ok: boolean; redirect: string } };
    expect(data).toMatchObject({ ok: true, redirect: "/settings/integrations/whatsapp?provider=whatsapp&connect=ok" });

    fake = freshAccount();
    const failed = await signupSubmit(
      new NextRequest("http://localhost:3000/api/integrations/whatsapp/signup", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://localhost:3000", "x-okun-csrf": csrf },
        body: JSON.stringify(signupInput(ctx, { wabaId: digits() })),
      }),
      { params: Promise.resolve({}) },
    );
    expect(((await failed.json()) as { data: { redirect: string } }).data.redirect).toBe(
      "/settings/integrations/whatsapp?provider=whatsapp&connect=failed&reason=waba_mismatch",
    );
  });

  it("nimmt die Signup-Seite von der globalen CSP aus — und nur sie", async () => {
    const rules = (await nextConfig.headers?.()) ?? [];
    const policyFor = (path: string, key: string) =>
      rules
        .filter((rule) => new RegExp(buildCustomRoute("header", rule).regex).test(path))
        .flatMap((rule) => rule.headers)
        .filter((header) => header.key.toLowerCase() === key.toLowerCase());

    expect(policyFor("/api/integrations/whatsapp/signup", "Content-Security-Policy")).toEqual([]);
    expect(policyFor("/api/integrations/whatsapp/signup", "Referrer-Policy")).toEqual([]);
    expect(policyFor("/api/integrations/whatsapp/signup", "X-Content-Type-Options")).toHaveLength(1);
    for (const path of ["/", "/settings/integrations/whatsapp", "/api/integrations/whatsapp/signup/start", "/api/v1/leads"]) {
      expect(policyFor(path, "Content-Security-Policy")).toHaveLength(1);
      expect(policyFor(path, "Referrer-Policy")).toHaveLength(1);
    }
  });
});
