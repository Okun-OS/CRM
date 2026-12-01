import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { readBody, route } from "@/lib/api/route";
import { consumeRateLimit } from "@/lib/api/rate-limit";
import { getActor } from "@/lib/auth/session";
import { can } from "@/lib/context";
import { signupResultPath, type WhatsAppSignupFailure } from "@/lib/setter/whatsapp-connection";
import { completeWhatsAppSignup, waSignupConfig } from "@/server/setter/whatsapp/connections";
import { createNonce, renderSignupPage, signupPageHeaders } from "@/server/setter/whatsapp/signup-page";
import { stateMatchesActor, verifySignupState } from "@/server/setter/whatsapp/signup-state";

/**
 * Embedded Signup für WhatsApp Business (Leitfaden §11.2).
 *
 * GET:  Eigene Seite mit Facebook-SDK, strikter CSP mit Nonce und
 *       `Cross-Origin-Opener-Policy: same-origin-allow-popups`. Nur mit
 *       gültigem `state`, der zur angemeldeten Sitzung passt.
 * POST: Abschluss mit `{ code, state, wabaId, phoneNumberId }` (Sitzung +
 *       CSRF) → `{ ok, redirect, … }`; die Seite leitet danach weiter.
 */
export const dynamic = "force-dynamic";

const PAGE_LIMIT = { limit: 30, windowMs: 10 * 60_000 };

function back(reason: WhatsAppSignupFailure): NextResponse {
  return new NextResponse(null, {
    status: 303,
    headers: { location: signupResultPath({ ok: false, reason }), ...signupPageHeaders(null) },
  });
}

export async function GET(req: NextRequest) {
  const actor = await getActor();
  if (!actor || !can(actor, "setter.manage")) return back("session");

  try {
    consumeRateLimit({ key: `whatsapp-signup-page:${actor.userId}`, ...PAGE_LIMIT });
  } catch {
    return new NextResponse("Zu viele Anfragen. Bitte später erneut versuchen.", {
      status: 429,
      headers: { "content-type": "text/plain; charset=utf-8", ...signupPageHeaders(null) },
    });
  }

  const state = verifySignupState(req.nextUrl.searchParams.get("state"));
  if (!state) return back("state");
  if (!stateMatchesActor(state, actor)) return back("session");

  const config = waSignupConfig();
  if (!config.appId || !config.appSecret || !config.configId) return back("not_configured");

  const nonce = createNonce();
  const html = renderSignupPage({
    nonce,
    appId: config.appId,
    configId: config.configId,
    graphVersion: config.graphVersion,
    state: req.nextUrl.searchParams.get("state") as string,
    organizationName: actor.organizationName,
  });
  return new NextResponse(html, {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8", ...signupPageHeaders(nonce) },
  });
}

const signupBody = z.object({
  code: z.string().max(4096),
  state: z.string().max(2048),
  wabaId: z.string().max(64).nullish(),
  phoneNumberId: z.string().max(64).nullish(),
});

export const POST = route(
  async ({ req, ctx }) => {
    const result = await completeWhatsAppSignup(ctx, await readBody(req, signupBody));
    return { ...result, redirect: signupResultPath(result) };
  },
  { permission: "setter.manage", rateLimit: { limit: 10, windowMs: 10 * 60_000, scope: "whatsapp-signup" } },
);
