import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import { env } from "@/lib/env";

/**
 * Signierter `state` für den Embedded Signup (Leitfaden §11.2, §12):
 * Mandant, Nutzer, Anbieter und Ablaufzeit, HMAC-SHA256 mit SESSION_SECRET.
 * Gültig allein reicht nicht — Signup-Seite und Abschluss prüfen zusätzlich,
 * dass er zur angemeldeten Sitzung passt (gleicher Mandant, gleicher Nutzer).
 */

/** Großzügig: Im Meta-Fenster legt man ggf. erst Konto und Nummer an (SMS-Code). */
export const SIGNUP_STATE_TTL_MS = 60 * 60_000;

export type SignupState = {
  organizationId: string;
  userId: string;
  provider: "whatsapp";
  /** Ablauf in Sekunden seit 1970 */
  exp: number;
};

/** Trennt diese Signatur von allen anderen, die mit SESSION_SECRET entstehen. */
const CONTEXT = "okun.whatsapp-signup-state.v1";
const MAX_LENGTH = 1024;

function sign(payload: string): string {
  return createHmac("sha256", env().SESSION_SECRET).update(`${CONTEXT}.${payload}`).digest("base64url");
}

export function createSignupState(actor: { organizationId: string; userId: string }, now = Date.now()): string {
  const state: SignupState = {
    organizationId: actor.organizationId,
    userId: actor.userId,
    provider: "whatsapp",
    exp: Math.floor((now + SIGNUP_STATE_TTL_MS) / 1000),
  };
  const payload = Buffer.from(JSON.stringify(state), "utf8").toString("base64url");
  return `${payload}.${sign(payload)}`;
}

/** Inhalt eines gültigen, nicht abgelaufenen `state` — sonst null. */
export function verifySignupState(value: unknown, now = Date.now()): SignupState | null {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_LENGTH) return null;
  const parts = value.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const [payload, signature] = parts;

  const expected = Buffer.from(sign(payload));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const state = parsed as Partial<SignupState>;
  if (
    typeof state.organizationId !== "string" ||
    typeof state.userId !== "string" ||
    state.provider !== "whatsapp" ||
    typeof state.exp !== "number" ||
    state.exp * 1000 <= now
  ) {
    return null;
  }
  return { organizationId: state.organizationId, userId: state.userId, provider: "whatsapp", exp: state.exp };
}

/** Gehört der `state` zur angemeldeten Person im aktiven Arbeitsbereich? */
export function stateMatchesActor(state: SignupState, actor: { organizationId: string; userId: string }): boolean {
  return state.organizationId === actor.organizationId && state.userId === actor.userId;
}
