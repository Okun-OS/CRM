import { route, readBody } from "@/lib/api/route";
import { connectOwnNumber, ownNumberSchema } from "@/server/setter/whatsapp/connections";

/**
 * Eigene Nummer direkt verbinden (für das Unternehmen, dem die Meta-App gehört).
 * Der Zugriffsschlüssel geht nur hier hinein, wird geprüft und verschlüsselt gespeichert;
 * die Antwort enthält ihn nie.
 */
export const POST = route(async ({ req, ctx }) => connectOwnNumber(ctx, await readBody(req, ownNumberSchema)), {
  permission: "setter.manage",
  rateLimit: { scope: "setter.whatsapp_own_number", limit: 10, windowMs: 10 * 60_000 },
});
