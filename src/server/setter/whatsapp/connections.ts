import "server-only";
import { createHash, randomInt } from "node:crypto";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { env } from "@/lib/env";
import { decryptSecret, encryptSecret } from "@/lib/crypto";
import { assertPermission, can, type ActorContext } from "@/lib/context";
import { assertFound, scope } from "@/lib/tenant";
import { writeAudit } from "@/lib/audit";
import { logWarn } from "@/lib/logger";
import { Prisma, type WaConnection } from "@/generated/prisma/client";
import { metaConfig, metaGraphVersion } from "@/server/integrations/meta";
import {
  SANDBOX_CONNECTION_LABEL,
  SIGNUP_FAILURES,
  WA_SIGNUP_PATH,
  WA_SIGNUP_START_PATH,
  WA_WEBHOOK_PATH,
  type WhatsAppSignupFailure,
} from "@/lib/setter/whatsapp-connection";
import { GraphError, graphRequest } from "./graph";
import { debugAccessToken, exchangeSignupCode, refreshSystemUserToken, type TokenInfo } from "./app-token";
import { stateMatchesActor, verifySignupState } from "./signup-state";

/**
 * WhatsApp-Verbindungen des Setters (Leitfaden §11.2, §12, §5.3).
 *
 * Live: Der Kunde verbindet seine eigene Rufnummer über Metas Embedded Signup;
 * das CRM tritt als Tech Provider auf. Gespeichert wird das Business-Token
 * samt Registrierungs-PIN — nur verschlüsselt, nie ausgeliefert, nie geloggt.
 * Testverbindung: ohne Zugangsdaten und ohne echte Zustellung.
 */

// ─── Konfiguration ─────────────────────────────────────────────────────────

/** Berechtigungen, die das Token aus dem Embedded Signup haben muss. */
export const WA_REQUIRED_SCOPES = ["whatsapp_business_management", "whatsapp_business_messaging"] as const;

export function waSignupConfig() {
  const { appId, appSecret, verifyToken } = metaConfig();
  return {
    appId,
    appSecret,
    verifyToken,
    configId: process.env.WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID?.trim() || null,
    graphVersion: metaGraphVersion(),
  };
}

/** Welche Variablen für WhatsApp noch fehlen — für die Einstellungsseite. */
export function waMissingConfig(): string[] {
  const config = waSignupConfig();
  return [
    config.appId ? null : "META_APP_ID",
    config.appSecret ? null : "META_APP_SECRET",
    config.configId ? null : "WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID",
    config.verifyToken ? null : "META_WEBHOOK_VERIFY_TOKEN",
  ].filter((name): name is string => name !== null);
}

/** Reicht die Konfiguration, um den Embedded Signup zu starten und abzuschließen? */
export function waSignupReady(): boolean {
  const config = waSignupConfig();
  return Boolean(config.appId && config.appSecret && config.configId);
}

export function waWebhookUrl(): string {
  return new URL(WA_WEBHOOK_PATH, env().APP_URL).toString();
}

// ─── Lesen ─────────────────────────────────────────────────────────────────

/** Was die Oberfläche von einer Verbindung sehen darf — ohne Zugangsdaten. */
export type WaConnectionView = {
  id: string;
  mode: WaConnection["mode"];
  status: WaConnection["status"];
  label: string | null;
  wabaId: string | null;
  wabaName: string | null;
  phoneNumberId: string | null;
  displayPhoneNumber: string | null;
  verifiedName: string | null;
  qualityRating: string | null;
  nameStatus: string | null;
  numberStatus: string | null;
  businessVerified: boolean | null;
  hasCredentials: boolean;
  liveReady: boolean;
  connectedAt: string | null;
  disconnectedAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  createdAt: string;
};

function toView(connection: WaConnection): WaConnectionView {
  return {
    id: connection.id,
    mode: connection.mode,
    status: connection.status,
    label: connection.label,
    wabaId: connection.wabaId,
    wabaName: connection.wabaName,
    phoneNumberId: connection.phoneNumberId,
    displayPhoneNumber: connection.displayPhoneNumber,
    verifiedName: connection.verifiedName,
    qualityRating: connection.qualityRating,
    nameStatus: connection.nameStatus,
    numberStatus: connection.numberStatus,
    businessVerified: connection.businessVerified,
    hasCredentials: Boolean(connection.credentialsCipher),
    liveReady: liveAdapterReady(connection),
    connectedAt: connection.connectedAt?.toISOString() ?? null,
    disconnectedAt: connection.disconnectedAt?.toISOString() ?? null,
    lastError: connection.lastError,
    lastErrorAt: connection.lastErrorAt?.toISOString() ?? null,
    createdAt: connection.createdAt.toISOString(),
  };
}

const STATUS_ORDER: Record<WaConnection["status"], number> = { CONNECTED: 0, ERROR: 1, DISCONNECTED: 2 };

/** Alle Verbindungen des Mandanten: verbundene zuerst, live vor Test, neueste zuerst. Ohne Geheimnisse. */
export async function listWaConnections(ctx: ActorContext): Promise<WaConnectionView[]> {
  assertPermission(ctx, "setter.read");
  const rows = await prisma.waConnection.findMany({ where: scope(ctx), orderBy: { createdAt: "desc" } });
  return rows
    .sort(
      (a, b) =>
        STATUS_ORDER[a.status] - STATUS_ORDER[b.status] ||
        (a.mode === b.mode ? 0 : a.mode === "LIVE" ? -1 : 1) ||
        (b.connectedAt?.getTime() ?? 0) - (a.connectedAt?.getTime() ?? 0),
    )
    .map(toView);
}

/**
 * Die Verbindung, über die der Setter sendet: eine verbundene Live-Nummer,
 * sonst die Testverbindung, sonst keine. Server-intern — enthält die
 * verschlüsselten Zugangsdaten; nie so an den Browser geben.
 */
export async function activeWaConnection(organizationId: string): Promise<WaConnection | null> {
  const connected = await prisma.waConnection.findMany({
    where: { organizationId, status: "CONNECTED" },
    orderBy: [{ connectedAt: { sort: "desc", nulls: "last" } }, { createdAt: "desc" }],
  });
  return connected.find((connection) => connection.mode === "LIVE") ?? connected.find((connection) => connection.mode === "SANDBOX") ?? null;
}

/** Kann der Live-Adapter über diese Verbindung echt senden? (sonst Sperrgrund `connection_not_live_ready`) */
export function liveAdapterReady(connection: Pick<WaConnection, "mode" | "status" | "credentialsCipher" | "phoneNumberId">): boolean {
  return (
    connection.mode === "LIVE" &&
    connection.status === "CONNECTED" &&
    Boolean(connection.credentialsCipher) &&
    Boolean(connection.phoneNumberId) &&
    Boolean(metaConfig().appSecret)
  );
}

export type WaCredentials = {
  accessToken: string;
  /** Registrierungs-PIN (Zwei-Schritt-Verifizierung) — null, wenn die Nummer schon registriert war. */
  pin: string | null;
  /** Ablauf des Schlüssels (ISO); null = läuft nie ab. 60-Tage-Schlüssel erneuert das CRM selbst. */
  expiresAt: string | null;
};

/** Entschlüsselte Zugangsdaten. Nur im Server verwenden, nie loggen oder ausliefern. */
export function waCredentials(connection: Pick<WaConnection, "credentialsCipher">): WaCredentials {
  if (!connection.credentialsCipher) throw new Error("Für diese WhatsApp-Verbindung sind keine Zugangsdaten gespeichert.");
  const parsed = JSON.parse(decryptSecret(connection.credentialsCipher)) as { accessToken?: unknown; pin?: unknown; expiresAt?: unknown };
  if (typeof parsed.accessToken !== "string" || !parsed.accessToken) {
    throw new Error("Die gespeicherten WhatsApp-Zugangsdaten sind unvollständig.");
  }
  return {
    accessToken: parsed.accessToken,
    pin: typeof parsed.pin === "string" ? parsed.pin : null,
    expiresAt: typeof parsed.expiresAt === "string" ? parsed.expiresAt : null,
  };
}

/** Alles für die Einstellungsseite „WhatsApp Business für den Setter“. */
export async function getWhatsAppSettings(ctx: ActorContext) {
  assertPermission(ctx, "setter.read");
  const [connections, active] = await Promise.all([listWaConnections(ctx), activeWaConnection(ctx.organizationId)]);
  const appUrl = env().APP_URL;
  return {
    connections,
    activeConnectionId: active?.id ?? null,
    activeMode: active?.mode ?? null,
    missingConfig: waMissingConfig(),
    signupReady: waSignupReady(),
    signupStartPath: WA_SIGNUP_START_PATH,
    webhookUrl: waWebhookUrl(),
    /** In der Meta-App unter „Gültige OAuth-Weiterleitungs-URIs“ */
    oauthRedirectUri: new URL(WA_SIGNUP_PATH, appUrl).toString(),
    /** In der Meta-App unter „Zulässige Domains für das JavaScript-SDK“ */
    sdkDomain: new URL(appUrl).origin,
    graphVersion: metaGraphVersion(),
    canManage: can(ctx, "setter.manage"),
  };
}

// ─── Testverbindung ────────────────────────────────────────────────────────

/** Legt die Testverbindung an — oder gibt die bestehende zurück. Keine echte Zustellung. */
export async function createSandboxConnection(ctx: ActorContext): Promise<WaConnectionView> {
  assertPermission(ctx, "setter.manage");
  const existing = await prisma.waConnection.findFirst({ where: { ...scope(ctx), mode: "SANDBOX", status: "CONNECTED" } });
  if (existing) return toView(existing);
  const created = await prisma.waConnection.create({
    data: {
      organizationId: ctx.organizationId,
      mode: "SANDBOX",
      status: "CONNECTED",
      label: SANDBOX_CONNECTION_LABEL,
      connectedById: ctx.userId,
      connectedAt: new Date(),
    },
  });
  await writeAudit(ctx, {
    action: "integration.connected",
    entityType: "IntegrationConnection",
    entityId: created.id,
    after: { provider: "WhatsApp", mode: "Testverbindung" },
  });
  return toView(created);
}

// ─── Trennen ───────────────────────────────────────────────────────────────

/**
 * Trennt eine Verbindung (Leitfaden §11.2, Schritt 10). Live: WABA-Abo bei
 * Meta beenden (404 = schon weg), Zugangsdaten löschen, Status getrennt.
 * Die Testverbindung wird entfernt.
 */
export async function disconnectWaConnection(
  ctx: ActorContext,
  id: string,
): Promise<{ ok: true; removed: boolean; warning: string | null }> {
  assertPermission(ctx, "setter.manage");
  const connection = assertFound(
    await prisma.waConnection.findFirst({ where: { id, ...scope(ctx) } }),
    "Die WhatsApp-Verbindung wurde nicht gefunden.",
  );

  if (connection.mode === "SANDBOX") {
    await prisma.waConnection.delete({ where: { id: connection.id } });
    await writeAudit(ctx, {
      action: "integration.disconnected",
      entityType: "IntegrationConnection",
      entityId: connection.id,
      before: { provider: "WhatsApp", mode: "Testverbindung" },
    });
    return { ok: true, removed: true, warning: null };
  }

  let warning: string | null = null;
  if (connection.credentialsCipher && connection.wabaId) {
    // Hängt noch eine andere verbundene Nummer am selben WABA, bleibt das Abo — sonst kämen deren Nachrichten nicht mehr an.
    const shared = await prisma.waConnection.count({
      where: { wabaId: connection.wabaId, mode: "LIVE", status: "CONNECTED", id: { not: connection.id } },
    });
    if (shared === 0) {
      try {
        const { accessToken } = waCredentials(connection);
        await graphRequest({ method: "DELETE", path: `${connection.wabaId}/subscribed_apps`, token: accessToken });
      } catch (error) {
        if (!(error instanceof GraphError && error.status === 404)) {
          // Abgelaufenes Token o. Ä.: lokal trotzdem trennen; eingehende Meldungen ohne aktive Verbindung werden ignoriert.
          logWarn("whatsapp.unsubscribe_failed", { connectionId: connection.id, reason: error instanceof Error ? error.message : String(error) });
          warning = "Das Abo bei Meta ließ sich nicht beenden. Die Verbindung ist im CRM trotzdem getrennt; im WhatsApp Manager können Sie die App zusätzlich entfernen.";
        }
      }
    }
  }

  await prisma.waConnection.update({
    where: { id: connection.id },
    data: { status: "DISCONNECTED", credentialsCipher: null, disconnectedAt: new Date(), lastError: null, lastErrorAt: null },
  });
  await writeAudit(ctx, {
    action: "integration.disconnected",
    entityType: "IntegrationConnection",
    entityId: connection.id,
    before: { provider: "WhatsApp Business", wabaId: connection.wabaId, phoneNumber: connection.displayPhoneNumber },
  });
  return { ok: true, removed: false, warning };
}

// ─── Embedded Signup ───────────────────────────────────────────────────────

export type WhatsAppSignupInput = {
  code: string;
  state: string;
  /** Aus dem Browser — nicht vertrauenswürdig, wird gegen die Freigaben des Tokens geprüft. */
  wabaId?: string | null;
  phoneNumberId?: string | null;
};

export type WhatsAppSignupResult =
  | { ok: true; connectionId: string | null; hints: string[]; duplicate: boolean }
  | { ok: false; reason: WhatsAppSignupFailure; message: string };

const signupInput = z.object({
  code: z.string().trim().min(1).max(4096),
  state: z.string().trim().min(1).max(2048),
  wabaId: z.string().trim().max(64).nullish(),
  phoneNumberId: z.string().trim().max(64).nullish(),
});

/** Merker gegen doppeltes Einlösen desselben Codes (Schlüssel = SHA-256 des Codes). */
const SIGNUP_EVENT_PROVIDER = "whatsapp_signup";
const GRAPH_ID = /^\d{1,32}$/;
const PHONE_NUMBER_PAGES = 10;

type WabaInfo = {
  id?: string;
  name?: string;
  currency?: string;
  account_review_status?: string;
  business_verification_status?: string;
};

type PhoneNumberInfo = {
  id: string;
  display_phone_number?: string;
  verified_name?: string;
  quality_rating?: string;
  status?: string;
  name_status?: string;
  code_verification_status?: string;
};

class NumberTaken extends Error {}

function failure(ctx: ActorContext, reason: WhatsAppSignupFailure, detail?: unknown): WhatsAppSignupResult {
  logWarn("whatsapp.signup_failed", {
    organizationId: ctx.organizationId,
    userId: ctx.userId,
    reason,
    detail: detail instanceof Error ? detail.message : detail,
  });
  return { ok: false, reason, message: SIGNUP_FAILURES[reason] };
}

/** Fehler eines Graph-Aufrufs nach dem Codetausch: fehlende Rechte oder sonstiger Austausch. */
function graphFailure(ctx: ActorContext, error: unknown, step: string): WhatsAppSignupResult {
  if (!(error instanceof GraphError)) throw error;
  const denied = error.status === 401 || error.status === 403 || error.code === 10 || error.code === 200 || error.code === 190;
  return failure(ctx, denied ? "permission" : "exchange", `${step}: ${error.message}`);
}

function randomPin(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

function codeHash(code: string): string {
  return createHash("sha256").update(code).digest("hex");
}

/**
 * Reserviert den Code, bevor er bei Meta eingelöst wird. Wurde er schon
 * eingereicht, kommt das frühere Ergebnis zurück — ohne zweiten Aufruf bei Meta.
 */
async function claimCode(ctx: ActorContext, hash: string): Promise<WhatsAppSignupResult | null> {
  try {
    await prisma.waWebhookEvent.create({
      data: {
        provider: SIGNUP_EVENT_PROVIDER,
        externalEventId: hash,
        organizationId: ctx.organizationId,
        eventType: "embedded_signup",
        status: "received",
      },
    });
    return null;
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")) throw error;
  }
  const earlier = await prisma.waWebhookEvent.findUnique({
    where: { provider_externalEventId: { provider: SIGNUP_EVENT_PROVIDER, externalEventId: hash } },
  });
  if (earlier?.organizationId === ctx.organizationId && earlier.status === "processed") {
    return { ok: true, connectionId: null, hints: [], duplicate: true };
  }
  const reason =
    earlier?.organizationId === ctx.organizationId && earlier.status === "ignored" && earlier.error && earlier.error in SIGNUP_FAILURES
      ? (earlier.error as WhatsAppSignupFailure)
      : "exchange";
  return failure(ctx, reason, "code_already_submitted");
}

async function settleClaim(hash: string, result: WhatsAppSignupResult): Promise<void> {
  await prisma.waWebhookEvent.update({
    where: { provider_externalEventId: { provider: SIGNUP_EVENT_PROVIDER, externalEventId: hash } },
    data: result.ok ? { status: "processed", error: null } : { status: "ignored", error: result.reason },
  });
}

async function listPhoneNumbers(wabaId: string, token: string): Promise<PhoneNumberInfo[]> {
  const numbers: PhoneNumberInfo[] = [];
  let after: string | undefined;
  for (let page = 0; page < PHONE_NUMBER_PAGES; page += 1) {
    const body = await graphRequest<{ data?: unknown[]; paging?: { cursors?: { after?: string }; next?: string } }>({
      method: "GET",
      path: `${wabaId}/phone_numbers`,
      token,
      query: {
        fields: "id,display_phone_number,verified_name,quality_rating,status,name_status,code_verification_status",
        limit: 100,
        after,
      },
    });
    for (const entry of body.data ?? []) {
      if (entry && typeof entry === "object" && typeof (entry as { id?: unknown }).id === "string") numbers.push(entry as PhoneNumberInfo);
    }
    after = body.paging?.next ? body.paging.cursors?.after : undefined;
    if (!after) break;
  }
  return numbers;
}

/**
 * Abschluss des Embedded Signup (Leitfaden §11.2, Server-Schritte 1–9).
 * Liefert nie Token oder PIN zurück; Fehler kommen als Grund, nicht als Ausnahme.
 */
export async function completeWhatsAppSignup(ctx: ActorContext, input: WhatsAppSignupInput): Promise<WhatsAppSignupResult> {
  assertPermission(ctx, "setter.manage");
  const data = signupInput.parse(input);

  const state = verifySignupState(data.state);
  if (!state) return failure(ctx, "state");
  if (!stateMatchesActor(state, ctx)) return failure(ctx, "session");

  const { appId, appSecret } = waSignupConfig();
  if (!appId || !appSecret) return failure(ctx, "not_configured");

  const hash = codeHash(data.code);
  const earlier = await claimCode(ctx, hash);
  if (earlier) return earlier;

  let result: WhatsAppSignupResult;
  try {
    result = await redeemSignupCode(ctx, data, { appId, appSecret });
  } catch (error) {
    await settleClaim(hash, { ok: false, reason: "exchange", message: SIGNUP_FAILURES.exchange }).catch(() => undefined);
    throw error;
  }
  await settleClaim(hash, result);
  return result;
}

async function redeemSignupCode(
  ctx: ActorContext,
  data: z.infer<typeof signupInput>,
  app: { appId: string; appSecret: string },
): Promise<WhatsAppSignupResult> {
  // 1. Code → Business-Token
  let token: string;
  try {
    token = await exchangeSignupCode(data.code, app);
  } catch (error) {
    if (!(error instanceof GraphError)) throw error;
    return failure(ctx, "exchange", `oauth: ${error.message}`);
  }

  // 2. Token prüfen: gültig, für diese App, mit beiden WhatsApp-Berechtigungen
  let info: TokenInfo;
  try {
    info = await debugAccessToken(token, app);
  } catch (error) {
    if (!(error instanceof GraphError)) throw error;
    return failure(ctx, "exchange", `debug_token: ${error.message}`);
  }
  if (!info.isValid || (info.appId !== null && info.appId !== app.appId)) return failure(ctx, "exchange", "token_invalid");
  const missingScopes = WA_REQUIRED_SCOPES.filter((name) => !info.scopes.includes(name));
  if (missingScopes.length > 0) return failure(ctx, "permission", `missing_scopes: ${missingScopes.join(",")}`);
  const granted = Array.from(
    new Set(info.granularScopes.filter((entry) => entry.scope === "whatsapp_business_management").flatMap((entry) => entry.targetIds)),
  );
  if (granted.length === 0) return failure(ctx, "permission", "no_waba_granted");

  // 3. Browser-Kennungen nur, wenn das Token genau dieses WABA freigibt
  const wabaId = data.wabaId || (granted.length === 1 ? granted[0] : null);
  if (!wabaId || !GRAPH_ID.test(wabaId) || !granted.includes(wabaId)) return failure(ctx, "waba_mismatch", "waba_not_granted");

  return attachAccount(ctx, { token, wabaId, phoneNumberId: data.phoneNumberId ?? null, pin: null, via: "embedded_signup" });
}

type AttachInput = {
  token: string;
  wabaId: string;
  /** null: nur erlaubt, wenn das WABA genau eine Nummer hat. */
  phoneNumberId: string | null;
  /** Bekannte Zwei-Schritt-PIN; sonst wird beim Registrieren eine zufällige gesetzt. */
  pin: string | null;
  via: "embedded_signup" | "manual";
  /** Ablauf des Schlüssels, falls er nicht dauerhaft ist. */
  tokenExpiresAt?: Date | null;
};

/**
 * Gemeinsamer Abschluss beider Wege (Embedded Signup und direkt verbundene
 * eigene Nummer): WABA und Nummer prüfen, Webhooks abonnieren, Nummer
 * registrieren, verschlüsselt speichern.
 */
async function attachAccount(ctx: ActorContext, input: AttachInput): Promise<WhatsAppSignupResult> {
  const { token, wabaId } = input;

  // 4. WABA
  let waba: WabaInfo;
  try {
    waba = await graphRequest<WabaInfo>({
      method: "GET",
      path: wabaId,
      token,
      query: { fields: "id,name,currency,account_review_status,business_verification_status" },
    });
  } catch (error) {
    return graphFailure(ctx, error, "waba");
  }

  // 5. Rufnummern des WABA — die gewählte muss dazugehören
  let numbers: PhoneNumberInfo[];
  try {
    numbers = await listPhoneNumbers(wabaId, token);
  } catch (error) {
    return graphFailure(ctx, error, "phone_numbers");
  }
  const phoneNumberId = input.phoneNumberId || (numbers.length === 1 ? numbers[0].id : null);
  const number = phoneNumberId && GRAPH_ID.test(phoneNumberId) ? numbers.find((entry) => entry.id === phoneNumberId) : undefined;
  if (!number) return failure(ctx, "waba_mismatch", "phone_not_in_waba");

  // Gehört die Nummer schon einem anderen Arbeitsbereich? Dann nichts bei Meta anfassen.
  const holder = await prisma.waConnection.findUnique({ where: { phoneNumberId: number.id }, select: { organizationId: true, status: true } });
  if (holder && holder.organizationId !== ctx.organizationId && holder.status !== "DISCONNECTED") return failure(ctx, "taken");

  // 6. App für Webhooks des WABA abonnieren
  try {
    await graphRequest({ method: "POST", path: `${wabaId}/subscribed_apps`, token });
  } catch (error) {
    return graphFailure(ctx, error, "subscribed_apps");
  }

  // 7. Nummer registrieren, falls noch nicht geschehen — ein Fehler hier trennt nicht, sondern wird Hinweis
  const hints: string[] = [];
  let pin: string | null = null;
  let numberStatus = number.status ?? null;
  let registerError: string | null = null;
  if (number.status !== "CONNECTED") {
    const candidate = input.pin ?? randomPin();
    try {
      await graphRequest({
        method: "POST",
        path: `${number.id}/register`,
        token,
        body: { messaging_product: "whatsapp", pin: candidate },
      });
      pin = candidate;
      numberStatus = "CONNECTED";
    } catch (error) {
      if (!(error instanceof GraphError)) throw error;
      logWarn("whatsapp.register_failed", { organizationId: ctx.organizationId, phoneNumberId: number.id, reason: error.message });
      registerError = `Die Rufnummer ließ sich bei WhatsApp nicht registrieren (Meta meldet: ${error.message}). Ohne Registrierung kann der Setter nicht senden. Wird die Nummer noch in der WhatsApp-App genutzt oder ist dort eine Zwei-Schritt-Verifizierung aktiv? Danach bitte erneut verbinden.`;
      hints.push(registerError);
    }
  }

  // 8. Unternehmensverifizierung
  const verification = waba.business_verification_status?.toLowerCase() ?? null;
  const businessVerified = verification ? verification === "verified" : null;
  if (businessVerified !== true) {
    hints.push("Ihr Unternehmen ist bei Meta noch nicht verifiziert – bis zur Verifizierung gelten niedrige Versandgrenzen.");
  }

  // 9. Speichern
  const now = new Date();
  const fields = {
    mode: "LIVE" as const,
    status: "CONNECTED" as const,
    label: number.verified_name ?? waba.name ?? null,
    wabaId,
    wabaName: waba.name ?? null,
    displayPhoneNumber: number.display_phone_number ?? null,
    verifiedName: number.verified_name ?? null,
    qualityRating: number.quality_rating ?? null,
    nameStatus: number.name_status ?? null,
    numberStatus,
    businessVerified,
    credentialsCipher: encryptSecret(
      JSON.stringify({ accessToken: token, pin: pin ?? input.pin, expiresAt: input.tokenExpiresAt ? input.tokenExpiresAt.toISOString() : null }),
    ),
    connectedById: ctx.userId,
    connectedAt: now,
    disconnectedAt: null,
    lastError: registerError,
    lastErrorAt: registerError ? now : null,
  };
  let connection: WaConnection;
  try {
    connection = await prisma.$transaction(async (tx) => {
      const current = await tx.waConnection.findUnique({ where: { phoneNumberId: number.id } });
      if (current && current.organizationId === ctx.organizationId) {
        return tx.waConnection.update({ where: { id: current.id }, data: fields });
      }
      if (current) {
        if (current.status !== "DISCONNECTED") throw new NumberTaken();
        // Dort getrennt: Nummer freigeben, der Verlauf des anderen Arbeitsbereichs bleibt ohne Kennung stehen.
        await tx.waConnection.update({ where: { id: current.id }, data: { phoneNumberId: null } });
      }
      return tx.waConnection.create({ data: { organizationId: ctx.organizationId, phoneNumberId: number.id, ...fields } });
    });
  } catch (error) {
    if (error instanceof NumberTaken || (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")) {
      return failure(ctx, "taken", "race");
    }
    throw error;
  }

  await writeAudit(ctx, {
    action: "integration.connected",
    entityType: "IntegrationConnection",
    entityId: connection.id,
    after: {
      provider: "WhatsApp Business",
      wabaId,
      phoneNumber: connection.displayPhoneNumber,
      verifiedName: connection.verifiedName,
      registered: numberStatus === "CONNECTED",
      businessVerified,
      via: input.via,
    },
  });
  return { ok: true, connectionId: connection.id, hints, duplicate: false };
}

// ─── Eigene Nummer direkt verbinden ────────────────────────────────────────

/**
 * Für das Unternehmen, dem die Meta-App selbst gehört: Meta lässt es im
 * Embedded Signup nicht auswählen („This Meta Business Account owns the app“).
 * Es verbindet seine Nummer deshalb mit einem Systemnutzer-Zugriffsschlüssel,
 * der WhatsApp-Konto-ID und der Telefonnummer-ID. Der Schlüssel wird genauso
 * geprüft und verschlüsselt gespeichert wie beim Embedded Signup.
 */
export const ownNumberSchema = z.object({
  wabaId: z.string().trim().regex(/^\d{5,32}$/, "Die WhatsApp-Konto-ID besteht nur aus Ziffern."),
  phoneNumberId: z.string().trim().regex(/^\d{5,32}$/, "Die Telefonnummer-ID besteht nur aus Ziffern."),
  accessToken: z
    .string()
    .trim()
    .min(20, "Der Zugriffsschlüssel ist zu kurz – bitte vollständig einfügen.")
    .max(2048)
    .refine((value) => !/\s/.test(value), "Der Zugriffsschlüssel enthält Leerzeichen – bitte ohne Leerzeichen einfügen."),
  pin: z
    .string()
    .trim()
    .regex(/^\d{6}$/, "Die PIN hat genau 6 Ziffern.")
    .optional()
    .or(z.literal("").transform(() => undefined)),
});

const MIN_TOKEN_LIFETIME_MS = 7 * 86_400_000;
/** So lange vor Ablauf wird ein 60-Tage-Schlüssel erneuert. */
const REFRESH_BEFORE_MS = 10 * 86_400_000;

const OWN_NUMBER_TEXTS = {
  not_configured: "Auf dem Server fehlen META_APP_ID oder META_APP_SECRET.",
  token_invalid: "Der Zugriffsschlüssel ist ungültig oder abgelaufen. Bitte einen neuen Systemnutzer-Schlüssel erzeugen und einfügen.",
  token_other_app: "Der Zugriffsschlüssel gehört zu einer anderen Meta-App. Bitte den Schlüssel für die App erzeugen, die das CRM verwendet.",
  waba_mismatch:
    "Die Telefonnummer-ID gehört nicht zu dieser WhatsApp-Konto-ID, oder der Systemnutzer hat auf dieses WhatsApp-Konto keinen Zugriff. Bitte beide IDs prüfen und dem Systemnutzer das WhatsApp-Konto zuweisen.",
  permission:
    "Meta verweigert den Zugriff. Bitte dem Systemnutzer das WhatsApp-Konto (volle Kontrolle) und die App zuweisen und den Schlüssel mit whatsapp_business_management und whatsapp_business_messaging erzeugen.",
  exchange: "Meta war nicht erreichbar oder hat einen Fehler gemeldet. Bitte in ein paar Minuten erneut versuchen.",
  taken: SIGNUP_FAILURES.taken,
} as const;

function ownNumberFailure(ctx: ActorContext, reason: WhatsAppSignupFailure, message: string, detail?: unknown): WhatsAppSignupResult {
  logWarn("whatsapp.own_number_failed", { organizationId: ctx.organizationId, userId: ctx.userId, reason, detail: detail instanceof Error ? detail.message : detail });
  return { ok: false, reason, message };
}

export async function connectOwnNumber(ctx: ActorContext, input: z.input<typeof ownNumberSchema>): Promise<WhatsAppSignupResult> {
  assertPermission(ctx, "setter.manage");
  const data = ownNumberSchema.parse(input);
  const { appId, appSecret } = waSignupConfig();
  if (!appId || !appSecret) return ownNumberFailure(ctx, "not_configured", OWN_NUMBER_TEXTS.not_configured);

  let info: TokenInfo;
  try {
    info = await debugAccessToken(data.accessToken, { appId, appSecret });
  } catch (error) {
    if (!(error instanceof GraphError)) throw error;
    return ownNumberFailure(ctx, "exchange", OWN_NUMBER_TEXTS.exchange, `debug_token: ${error.message}`);
  }
  if (!info.isValid) return ownNumberFailure(ctx, "permission", OWN_NUMBER_TEXTS.token_invalid, "token_invalid");
  if (info.appId !== null && info.appId !== appId) return ownNumberFailure(ctx, "permission", OWN_NUMBER_TEXTS.token_other_app, "token_other_app");
  const missingScopes = WA_REQUIRED_SCOPES.filter((name) => !info.scopes.includes(name));
  if (missingScopes.length > 0) {
    return ownNumberFailure(
      ctx,
      "permission",
      `Dem Zugriffsschlüssel fehlen Berechtigungen: ${missingScopes.join(", ")}. Beim Erzeugen des Schlüssels bitte beide anhaken.`,
      "missing_scopes",
    );
  }
  // Vorläufige Test-Schlüssel (Stunden bis wenige Tage) taugen nicht; 60-Tage-Systemnutzer-Schlüssel erneuert das CRM selbst.
  if (info.expiresAt && info.expiresAt.getTime() - Date.now() < MIN_TOKEN_LIFETIME_MS) {
    const date = info.expiresAt.toLocaleString("de-DE", { timeZone: "Europe/Berlin", dateStyle: "short", timeStyle: "short" });
    return ownNumberFailure(
      ctx,
      "permission",
      `Dieser Zugriffsschlüssel läuft schon am ${date} ab – vermutlich ein vorläufiger Test-Schlüssel. Bitte einen Systemnutzer-Schlüssel erzeugen (Ablauf „Nie“ oder 60 Tage).`,
      "token_expires_soon",
    );
  }
  // Gibt das Token WABAs ausdrücklich frei, muss dieses dabei sein; ohne Liste gilt, was dem Systemnutzer zugewiesen ist.
  const granted = info.granularScopes.filter((entry) => entry.scope === "whatsapp_business_management").flatMap((entry) => entry.targetIds);
  if (granted.length > 0 && !granted.includes(data.wabaId)) return ownNumberFailure(ctx, "waba_mismatch", OWN_NUMBER_TEXTS.waba_mismatch, "waba_not_granted");

  const result = await attachAccount(ctx, {
    token: data.accessToken,
    wabaId: data.wabaId,
    phoneNumberId: data.phoneNumberId,
    pin: data.pin ?? null,
    via: "manual",
    tokenExpiresAt: info.expiresAt,
  });
  if (result.ok) {
    if (info.expiresAt) {
      const date = info.expiresAt.toLocaleDateString("de-DE", { timeZone: "Europe/Berlin" });
      result.hints.push(`Der Zugriffsschlüssel gilt bis ${date}. Das CRM erneuert ihn automatisch rechtzeitig vorher.`);
    }
    return result;
  }
  return { ...result, message: OWN_NUMBER_TEXTS[result.reason as keyof typeof OWN_NUMBER_TEXTS] ?? result.message };
}

/**
 * 60-Tage-Schlüssel rechtzeitig erneuern (stündlich vom Worker aufgerufen).
 * Scheitert es, steht der Grund an der Verbindung — die Einstellungsseite zeigt ihn.
 */
export async function refreshExpiringWhatsAppTokens(now = new Date()): Promise<{ refreshed: number; failed: number }> {
  const { appId, appSecret } = waSignupConfig();
  if (!appId || !appSecret) return { refreshed: 0, failed: 0 };
  const connections = await prisma.waConnection.findMany({
    where: { mode: "LIVE", status: "CONNECTED", credentialsCipher: { not: null } },
  });
  let refreshed = 0;
  let failed = 0;
  for (const connection of connections) {
    let credentials: WaCredentials;
    try {
      credentials = waCredentials(connection);
    } catch {
      continue;
    }
    if (!credentials.expiresAt) continue;
    const expiresAt = new Date(credentials.expiresAt);
    if (Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() - now.getTime() > REFRESH_BEFORE_MS) continue;
    try {
      const next = await refreshSystemUserToken(credentials.accessToken, { appId, appSecret });
      const nextExpiresAt = next.expiresAt ?? (await debugAccessToken(next.accessToken, { appId, appSecret })).expiresAt;
      await prisma.waConnection.update({
        where: { id: connection.id },
        data: {
          credentialsCipher: encryptSecret(
            JSON.stringify({ accessToken: next.accessToken, pin: credentials.pin, expiresAt: nextExpiresAt ? nextExpiresAt.toISOString() : null }),
          ),
          lastError: null,
          lastErrorAt: null,
        },
      });
      refreshed++;
    } catch (error) {
      if (!(error instanceof GraphError)) throw error;
      failed++;
      const date = expiresAt.toLocaleDateString("de-DE", { timeZone: "Europe/Berlin" });
      logWarn("whatsapp.token_refresh_failed", { organizationId: connection.organizationId, connectionId: connection.id, reason: error.message });
      await prisma.waConnection.update({
        where: { id: connection.id },
        data: {
          lastError: `Der WhatsApp-Zugriffsschlüssel ließ sich nicht automatisch erneuern (Meta meldet: ${error.message}). Bitte bis ${date} unter „Eigene Nummer direkt verbinden“ einen neuen Schlüssel eintragen.`,
          lastErrorAt: now,
        },
      });
    }
  }
  return { refreshed, failed };
}
