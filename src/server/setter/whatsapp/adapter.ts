import "server-only";
import { createHash } from "node:crypto";
import { prisma } from "@/lib/db";
import { decryptSecret } from "@/lib/crypto";
import { metaConfig } from "@/server/integrations/meta";
import { GraphError, graphRequest } from "./graph";

/**
 * WhatsApp-Adapter des Setters — live (Cloud API) und Testmodus mit
 * identischer Schnittstelle (Leitfaden §2.9, §11.1). Der Testmodus stellt
 * nichts zu und meldet das überall sichtbar.
 */

export type WaConnectionRecord = {
  id: string;
  organizationId: string;
  mode: "LIVE" | "SANDBOX";
  status: string;
  phoneNumberId: string | null;
  wabaId: string | null;
  credentialsCipher: string | null;
  displayPhoneNumber: string | null;
  label: string | null;
};

export type SendOutcome =
  | { ok: true; externalMessageId: string }
  /** Sicher nicht gesendet (429, Netzwerk vor der Übertragung) → später erneut versuchen. */
  | { ok: false; kind: "retry"; message: string }
  /** Unklar, ob zugestellt (Zeitüberschreitung, 5xx, Antwort ohne ID) → nie automatisch wiederholen. */
  | { ok: false; kind: "unclear"; message: string }
  /** Abgelehnt (4xx) → fehlgeschlagen. */
  | { ok: false; kind: "error"; message: string };

export interface WhatsAppAdapter {
  readonly mode: "LIVE" | "SANDBOX";
  sendText(input: { to: string; body: string; callbackData: string }): Promise<SendOutcome>;
  sendTemplate(input: { to: string; name: string; language: string; params: string[]; callbackData: string }): Promise<SendOutcome>;
  submitTemplate(input: {
    name: string;
    language: string;
    category: string;
    text: string;
    examples: string[];
  }): Promise<{ externalId: string; status: string }>;
  templateStatus(externalId: string): Promise<{ status: string; rejectedReason: string | null }>;
}

/** Die Verbindung, über die der Setter sendet: live bevorzugt, sonst Testverbindung. */
export async function resolveConnection(organizationId: string): Promise<WaConnectionRecord | null> {
  const connections = await prisma.waConnection.findMany({
    where: { organizationId, status: "CONNECTED" },
    orderBy: { connectedAt: "desc" },
    select: {
      id: true,
      organizationId: true,
      mode: true,
      status: true,
      phoneNumberId: true,
      wabaId: true,
      credentialsCipher: true,
      displayPhoneNumber: true,
      label: true,
    },
  });
  return connections.find((connection) => connection.mode === "LIVE") ?? connections[0] ?? null;
}

/** Live nur, wenn Zugangsdaten, Rufnummer und App-Geheimnis da sind. */
export function adapterReady(connection: WaConnectionRecord): boolean {
  if (connection.mode === "SANDBOX") return true;
  return Boolean(connection.credentialsCipher && connection.phoneNumberId && metaConfig().appSecret);
}

export function adapterFor(connection: WaConnectionRecord): WhatsAppAdapter {
  return connection.mode === "SANDBOX" ? sandboxAdapter : liveAdapter(connection);
}

/* ── Testmodus ─────────────────────────────────────────────────────────── */

const sandboxAdapter: WhatsAppAdapter = {
  mode: "SANDBOX",
  async sendText(input) {
    return { ok: true, externalMessageId: sandboxId(input.callbackData) };
  },
  async sendTemplate(input) {
    return { ok: true, externalMessageId: sandboxId(input.callbackData) };
  },
  async submitTemplate(input) {
    // Im Testmodus gilt eine eingereichte Vorlage sofort als genehmigt.
    return { externalId: `sandbox_tpl_${createHash("sha256").update(input.name).digest("hex").slice(0, 16)}`, status: "APPROVED" };
  },
  async templateStatus() {
    return { status: "APPROVED", rejectedReason: null };
  },
};

function sandboxId(key: string): string {
  return `wamid.sandbox.${createHash("sha256").update(`${key}:${Date.now()}:${Math.random()}`).digest("hex").slice(0, 24)}`;
}

/* ── Live (Cloud API) ──────────────────────────────────────────────────── */

function liveAdapter(connection: WaConnectionRecord): WhatsAppAdapter {
  const token = () => {
    if (!connection.credentialsCipher) throw new Error("Keine Zugangsdaten für diese WhatsApp-Verbindung.");
    const credentials = JSON.parse(decryptSecret(connection.credentialsCipher)) as { accessToken?: string };
    if (!credentials.accessToken) throw new Error("Keine Zugangsdaten für diese WhatsApp-Verbindung.");
    return credentials.accessToken;
  };
  const toNumber = (phone: string) => phone.replace(/\D/g, "");

  async function send(body: Record<string, unknown>): Promise<SendOutcome> {
    if (!connection.phoneNumberId) return { ok: false, kind: "error", message: "Die Verbindung hat keine Rufnummer." };
    try {
      const result = await graphRequest<{ messages?: { id?: string }[] }>({
        method: "POST",
        path: `${connection.phoneNumberId}/messages`,
        token: token(),
        body: { messaging_product: "whatsapp", ...body },
      });
      const id = result.messages?.[0]?.id;
      return id ? { ok: true, externalMessageId: id } : { ok: false, kind: "unclear", message: "Antwort ohne Nachrichten-ID." };
    } catch (error) {
      if (error instanceof GraphError) {
        if (error.status === 0 && !error.timedOut) return { ok: false, kind: "retry", message: error.message };
        if (error.status === 429 || error.code === 130429 || error.code === 80007) return { ok: false, kind: "retry", message: error.message };
        if (error.timedOut || error.status >= 500) return { ok: false, kind: "unclear", message: error.message };
        return { ok: false, kind: "error", message: error.message };
      }
      return { ok: false, kind: "error", message: error instanceof Error ? error.message : "Unbekannter Fehler" };
    }
  }

  return {
    mode: "LIVE",
    sendText(input) {
      return send({
        recipient_type: "individual",
        to: toNumber(input.to),
        type: "text",
        text: { body: input.body, preview_url: false },
        biz_opaque_callback_data: input.callbackData,
      });
    },
    sendTemplate(input) {
      return send({
        to: toNumber(input.to),
        type: "template",
        template: {
          name: input.name,
          language: { code: input.language },
          components: input.params.length
            ? [{ type: "body", parameters: input.params.map((text) => ({ type: "text", text })) }]
            : [],
        },
        biz_opaque_callback_data: input.callbackData,
      });
    },
    async submitTemplate(input) {
      if (!connection.wabaId) throw new Error("Die Verbindung hat kein WhatsApp-Business-Konto.");
      const result = await graphRequest<{ id: string; status?: string }>({
        method: "POST",
        path: `${connection.wabaId}/message_templates`,
        token: token(),
        body: {
          name: input.name,
          language: input.language,
          category: input.category.toUpperCase(),
          components: [
            {
              type: "BODY",
              text: input.text,
              ...(input.examples.length ? { example: { body_text: [input.examples] } } : {}),
            },
          ],
        },
      });
      return { externalId: result.id, status: result.status ?? "PENDING" };
    },
    async templateStatus(externalId) {
      const result = await graphRequest<{ status?: string; rejected_reason?: string }>({
        method: "GET",
        path: externalId,
        token: token(),
        query: { fields: "status,rejected_reason" },
      });
      const reason = result.rejected_reason && result.rejected_reason !== "NONE" ? result.rejected_reason : null;
      return { status: result.status ?? "PENDING", rejectedReason: reason };
    },
  };
}

/** Meta-Status → Status im CRM (§6). */
export function mapTemplateStatus(status: string): "SUBMITTED" | "APPROVED" | "REJECTED" | "PAUSED" | "DISABLED" {
  switch (status.toUpperCase()) {
    case "APPROVED":
      return "APPROVED";
    case "REJECTED":
      return "REJECTED";
    case "PAUSED":
      return "PAUSED";
    case "DISABLED":
      return "DISABLED";
    default:
      return "SUBMITTED";
  }
}
