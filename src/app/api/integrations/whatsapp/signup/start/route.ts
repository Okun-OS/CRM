import { NextResponse } from "next/server";
import { getActor } from "@/lib/auth/session";
import { can } from "@/lib/context";
import { signupResultPath, WA_SIGNUP_PATH } from "@/lib/setter/whatsapp-connection";
import { waSignupReady } from "@/server/setter/whatsapp/connections";
import { createSignupState } from "@/server/setter/whatsapp/signup-state";

/**
 * „WhatsApp Business verbinden“ in den Einstellungen: erzeugt den signierten
 * `state` für die angemeldete Person und leitet zur Signup-Seite weiter.
 * Ändert nichts am Server — der `state` ist zustandslos signiert.
 */
export const dynamic = "force-dynamic";

const NO_CACHE = { "cache-control": "no-store", "referrer-policy": "no-referrer" };

function redirect(location: string): NextResponse {
  return new NextResponse(null, { status: 303, headers: { location, ...NO_CACHE } });
}

export async function GET() {
  const actor = await getActor();
  if (!actor || !can(actor, "setter.manage")) return redirect(signupResultPath({ ok: false, reason: "session" }));
  if (!waSignupReady()) return redirect(signupResultPath({ ok: false, reason: "not_configured" }));
  return redirect(`${WA_SIGNUP_PATH}?state=${encodeURIComponent(createSignupState(actor))}`);
}
