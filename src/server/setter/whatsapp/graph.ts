import "server-only";
import { createHmac } from "node:crypto";
import { metaConfig, metaGraphVersion } from "@/server/integrations/meta";

/**
 * Aufrufe an die Meta Graph API für WhatsApp (Leitfaden §11.1).
 * Jeder Aufruf geht mit `appsecret_proof`, wenn ein App-Geheimnis gesetzt ist.
 * `META_GRAPH_BASE_URL` nur für Tests gegen Nachbauten.
 */

const TIMEOUT_MS = 15_000;

export function graphBaseUrl(): string {
  return `${(process.env.META_GRAPH_BASE_URL?.trim() || "https://graph.facebook.com").replace(/\/$/, "")}/${metaGraphVersion()}`;
}

export class GraphError extends Error {
  constructor(
    message: string,
    /** HTTP-Status; 0 = Netzwerkfehler vor der Antwort */
    readonly status: number,
    readonly code: number | null,
    /** Zeitüberschreitung, nachdem die Anfrage raus war — Ergebnis unklar. */
    readonly timedOut = false,
  ) {
    super(message);
    this.name = "GraphError";
  }
}

export type GraphRequest = {
  method: "GET" | "POST" | "DELETE";
  path: string;
  token: string;
  query?: Record<string, string | number | undefined>;
  /** JSON-Body (POST) */
  body?: unknown;
};

export async function graphRequest<T>(request: GraphRequest): Promise<T> {
  const { appSecret } = metaConfig();
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(request.query ?? {})) if (value !== undefined) query.set(key, String(value));
  if (appSecret) query.set("appsecret_proof", createHmac("sha256", appSecret).update(request.token).digest("hex"));
  const url = `${graphBaseUrl()}/${request.path.replace(/^\//, "")}${query.size ? `?${query.toString()}` : ""}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(url, {
      method: request.method,
      headers: {
        authorization: `Bearer ${request.token}`,
        ...(request.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: request.body !== undefined ? JSON.stringify(request.body) : undefined,
      signal: controller.signal,
    });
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
