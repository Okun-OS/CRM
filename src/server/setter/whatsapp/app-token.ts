import "server-only";
import { GraphError, graphBaseUrl } from "./graph";

/**
 * Aufrufe mit den Zugangsdaten der App statt mit dem Token des Kunden
 * (Leitfaden §11.2, Server-Schritte 1–2): den Code aus dem Embedded Signup
 * gegen das Business-Token tauschen und dieses Token prüfen. Gleiche
 * Basis-URL wie `graphRequest`, also in Tests derselbe Nachbau.
 *
 * Die Adressen enthalten das App-Geheimnis bzw. den Code — sie werden nie
 * geloggt, und Fehlermeldungen nennen sie nicht.
 */

const TIMEOUT_MS = 15_000;

type AppCredentials = { appId: string; appSecret: string };

async function appGet<T>(path: string, query: Record<string, string>): Promise<T> {
  const url = `${graphBaseUrl()}/${path}?${new URLSearchParams(query).toString()}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(url, { method: "GET", signal: controller.signal });
  } catch (error) {
    const timedOut = controller.signal.aborted;
    throw new GraphError(
      timedOut ? "Meta hat nicht rechtzeitig geantwortet." : `Meta ist nicht erreichbar: ${(error as Error).message}`,
      0,
      null,
      timedOut,
    );
  } finally {
    clearTimeout(timer);
  }
  const body = (await response.json().catch(() => null)) as (T & { error?: { message?: string; code?: number } }) | null;
  if (!response.ok || !body || (body as { error?: unknown }).error) {
    const error = body?.error;
    throw new GraphError(error?.message ?? `HTTP ${response.status}`, response.status, error?.code ?? null);
  }
  return body;
}

/** Schritt 1: Code → Business-Token (ohne `redirect_uri`, so verlangt es der Embedded Signup). */
export async function exchangeSignupCode(code: string, app: AppCredentials): Promise<string> {
  const body = await appGet<{ access_token?: unknown }>("oauth/access_token", {
    client_id: app.appId,
    client_secret: app.appSecret,
    code,
  });
  if (typeof body.access_token !== "string" || !body.access_token) {
    throw new GraphError("Meta hat kein Zugriffstoken geliefert.", 200, null);
  }
  return body.access_token;
}

export type TokenInfo = {
  isValid: boolean;
  appId: string | null;
  /** Ablauf; null = läuft nie ab (Systemnutzer mit Ablauf „Nie“). */
  expiresAt: Date | null;
  scopes: string[];
  /** Je Berechtigung die freigegebenen Objekte (bei WhatsApp: WABA-IDs). */
  granularScopes: { scope: string; targetIds: string[] }[];
};

/** Schritt 2: Was darf das Token? Geprüft mit dem App-Token `<APP_ID>|<APP_SECRET>`. */
export async function debugAccessToken(token: string, app: AppCredentials): Promise<TokenInfo> {
  const body = await appGet<{
    data?: {
      is_valid?: unknown;
      app_id?: unknown;
      expires_at?: unknown;
      scopes?: unknown;
      granular_scopes?: unknown;
    };
  }>("debug_token", { input_token: token, access_token: `${app.appId}|${app.appSecret}` });
  const data = body.data ?? {};
  const strings = (value: unknown) => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : []);
  const granular = Array.isArray(data.granular_scopes) ? data.granular_scopes : [];
  return {
    isValid: data.is_valid === true,
    appId: typeof data.app_id === "string" || typeof data.app_id === "number" ? String(data.app_id) : null,
    expiresAt: typeof data.expires_at === "number" && data.expires_at > 0 ? new Date(data.expires_at * 1000) : null,
    scopes: strings(data.scopes),
    granularScopes: granular
      .filter((entry): entry is { scope: string; target_ids?: unknown } => Boolean(entry) && typeof entry.scope === "string")
      .map((entry) => ({ scope: entry.scope, targetIds: strings(entry.target_ids).map(String) })),
  };
}
