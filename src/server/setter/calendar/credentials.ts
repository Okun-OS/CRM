import "server-only";
import { prisma } from "@/lib/db";
import { decryptSecret, encryptSecret } from "@/lib/crypto";
import { logWarn } from "@/lib/logger";
import { sha256Hex } from "./http";
import { CalendarError, type CalendarContext, type CalendarProviderKind } from "./types";

/**
 * Zugangsdaten der Live-Kalender: gespeichert ist nur der Refresh-Token
 * (AES-256-GCM in `credentialsCipher`). Zugriffstokens leben ausschließlich im
 * Speicher dieses Prozesses, bis kurz vor ihrem Ablauf.
 */

export type LiveConnection = {
  id: string;
  organizationId: string;
  provider: CalendarProviderKind;
  calendarId: string | null;
  calendarName: string | null;
  credentialsCipher: string;
};

export type TokenGrant = {
  accessToken: string;
  /** Sekunden */
  expiresIn: number;
  /** Microsoft liefert bei jeder Erneuerung einen neuen Refresh-Token. */
  refreshToken?: string | null;
};

/** So lange vor Ablauf wird ein Zugriffstoken nicht mehr benutzt. */
const EXPIRY_MARGIN_MS = 60_000;

type CachedToken = { accessToken: string; expiresAt: number; fingerprint: string };
const tokenCache = new Map<string, CachedToken>();

/** Nur für Tests: zwischengespeicherte Zugriffstokens verwerfen. */
export function resetCalendarTokenCache(): void {
  tokenCache.clear();
}

export function forgetAccessToken(connectionId: string): void {
  tokenCache.delete(connectionId);
}

/** Lädt eine verbundene Live-Verbindung des Mandanten — sonst `not_configured`. */
export async function loadLiveConnection(ctx: Pick<CalendarContext, "organizationId" | "connectionId">, provider: CalendarProviderKind): Promise<LiveConnection> {
  const connection = await prisma.calendarConnection.findFirst({
    where: { id: ctx.connectionId, organizationId: ctx.organizationId, provider, status: "CONNECTED" },
    select: { id: true, organizationId: true, provider: true, calendarId: true, calendarName: true, credentialsCipher: true },
  });
  if (!connection?.credentialsCipher) {
    throw new CalendarError("Der Kalender ist nicht verbunden.", "not_configured");
  }
  return { ...connection, credentialsCipher: connection.credentialsCipher };
}

export function requireCalendarId(connection: LiveConnection): string {
  if (!connection.calendarId) throw new CalendarError("Für diese Verbindung ist noch kein Kalender gewählt.", "not_configured");
  return connection.calendarId;
}

/**
 * Zugriffstoken aus dem Speicher oder per Refresh-Token neu. Ein neuer
 * Refresh-Token wird sofort verschlüsselt gespeichert — in einem eigenen
 * Schreibvorgang, nie in einer laufenden Transaktion des Aufrufers.
 */
export async function accessTokenFor(connection: LiveConnection, refresh: (refreshToken: string) => Promise<TokenGrant>): Promise<string> {
  const fingerprint = sha256Hex(connection.credentialsCipher);
  const cached = tokenCache.get(connection.id);
  if (cached && cached.fingerprint === fingerprint && cached.expiresAt - EXPIRY_MARGIN_MS > Date.now()) return cached.accessToken;

  let refreshToken: string;
  try {
    refreshToken = decryptSecret(connection.credentialsCipher);
  } catch {
    throw new CalendarError("Die gespeicherten Zugangsdaten lassen sich nicht lesen. Bitte den Kalender neu verbinden.", "token_invalid");
  }

  let grant: TokenGrant;
  try {
    grant = await refresh(refreshToken);
  } catch (error) {
    tokenCache.delete(connection.id);
    if (error instanceof CalendarError && error.code === "token_invalid") await markConnectionError(connection, error.message);
    throw error;
  }

  let currentFingerprint = fingerprint;
  if (grant.refreshToken && grant.refreshToken !== refreshToken) {
    const cipher = encryptSecret(grant.refreshToken);
    // Nur zurückschreiben, solange die Verbindung besteht: Wer inzwischen
    // getrennt hat, bekommt keinen Token in die Datenbank zurück.
    const updated = await prisma.calendarConnection.updateMany({
      where: { id: connection.id, organizationId: connection.organizationId, status: { not: "DISCONNECTED" }, credentialsCipher: { not: null } },
      data: { credentialsCipher: cipher },
    });
    if (updated.count === 0) throw new CalendarError("Der Kalender wurde inzwischen getrennt.", "not_configured");
    connection.credentialsCipher = cipher;
    currentFingerprint = sha256Hex(cipher);
  }

  tokenCache.set(connection.id, {
    accessToken: grant.accessToken,
    expiresAt: Date.now() + Math.max(0, grant.expiresIn) * 1000,
    fingerprint: currentFingerprint,
  });
  return grant.accessToken;
}

/**
 * Führt einen API-Aufruf mit gültigem Zugriffstoken aus. Lehnt der Dienst den
 * Token ab (401), obwohl er noch nicht abgelaufen sein sollte, wird einmal mit
 * einem frisch erneuerten Token wiederholt.
 */
export async function withAccessToken<T>(
  connection: LiveConnection,
  refresh: (refreshToken: string) => Promise<TokenGrant>,
  call: (accessToken: string) => Promise<T>,
): Promise<T> {
  const token = await accessTokenFor(connection, refresh);
  try {
    return await call(token);
  } catch (error) {
    if (!(error instanceof CalendarError) || error.code !== "token_invalid") throw error;
    forgetAccessToken(connection.id);
    return call(await accessTokenFor(connection, refresh));
  }
}

/** Refresh-Token abgelehnt: Verbindung als fehlerhaft markieren, damit die Oberfläche „neu verbinden“ zeigt. */
async function markConnectionError(connection: LiveConnection, message: string): Promise<void> {
  try {
    await prisma.calendarConnection.updateMany({
      where: { id: connection.id, organizationId: connection.organizationId, status: "CONNECTED" },
      data: { status: "ERROR", lastError: message.slice(0, 500), lastErrorAt: new Date() },
    });
  } catch (error) {
    logWarn("setter.calendar.mark_error_failed", { connectionId: connection.id, reason: (error as Error).message });
  }
}
