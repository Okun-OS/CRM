import { route, readBody } from "@/lib/api/route";
import { reactivationStartSchema } from "@/lib/setter/reactivation";
import { listReactivations, startReactivation } from "@/server/setter/reactivation";

export const GET = route(async ({ ctx }) => listReactivations(ctx), { permission: "setter.read" });
/** Start nur mit genehmigter Vorlage und ausdrücklicher Bestätigung (`confirm: true`). */
export const POST = route(async ({ req, ctx }) => startReactivation(ctx, await readBody(req, reactivationStartSchema)), {
  permission: "setter.manage",
  rateLimit: { scope: "setter.reactivation", limit: 10, windowMs: 60 * 60_000 },
});
