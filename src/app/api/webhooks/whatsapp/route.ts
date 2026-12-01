import { timingSafeEqual } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { metaConfig, verifyMetaSignature } from "@/server/integrations/meta";
import { recordWhatsAppWebhook } from "@/server/setter/inbound";
import { logError, logWarn } from "@/lib/logger";

/**
 * WhatsApp-Webhook (Leitfaden §7.5, §11.1). In der Meta-App unter
 * Webhooks → „WhatsApp Business Account“ diese Adresse eintragen, Feld
 * `messages` abonnieren. Signatur über den unveränderten Roh-Body.
 */

export const dynamic = "force-dynamic";
const MAX_BODY = 1024 * 1024;

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export async function GET(request: NextRequest) {
  const url = new URL(request.url);
  const mode = url.searchParams.get("hub.mode");
  const token = url.searchParams.get("hub.verify_token") ?? "";
  const challenge = url.searchParams.get("hub.challenge") ?? "";
  const expected = metaConfig().verifyToken;
  if (mode === "subscribe" && expected && safeEqual(token, expected)) {
    return new NextResponse(challenge, { status: 200, headers: { "content-type": "text/plain" } });
  }
  return new NextResponse("Forbidden", { status: 403 });
}

export async function POST(request: NextRequest) {
  const secret = metaConfig().appSecret;
  if (!secret) return NextResponse.json({ ok: false, error: "not_configured" }, { status: 503 });
  const length = Number(request.headers.get("content-length") ?? 0);
  if (length > MAX_BODY) return NextResponse.json({ ok: false, error: "too_large" }, { status: 413 });
  const raw = await request.text();
  if (raw.length > MAX_BODY) return NextResponse.json({ ok: false, error: "too_large" }, { status: 413 });
  if (!verifyMetaSignature(raw, request.headers.get("x-hub-signature-256"), secret)) {
    logWarn("setter.webhook_bad_signature", {});
    return NextResponse.json({ ok: false, error: "signature" }, { status: 401 });
  }
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return NextResponse.json({ ok: false, error: "json" }, { status: 400 });
  }
  try {
    const result = await recordWhatsAppWebhook(payload);
    return NextResponse.json(result);
  } catch (error) {
    // Lieber 500, damit Meta erneut zustellt — die Verarbeitung ist idempotent.
    logError("setter.webhook_failed", error);
    return NextResponse.json({ ok: false }, { status: 500 });
  }
}
