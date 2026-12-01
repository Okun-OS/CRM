import { route, readBody } from "@/lib/api/route";
import { reactivationCriteriaSchema } from "@/lib/setter/reactivation";
import { previewReactivation } from "@/server/setter/reactivation";

/** Vorschau ohne Versand: Anzahl und Ausschlussgründe. */
export const POST = route(async ({ req, ctx }) => previewReactivation(ctx, await readBody(req, reactivationCriteriaSchema)), { permission: "setter.manage" });
