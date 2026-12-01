import { route, readBody } from "@/lib/api/route";
import { insightSchema } from "@/lib/setter/simulation";
import { applySimulationInsight } from "@/server/setter/simulation";

/** „Erkenntnis übernehmen“ — schreibt in den Entwurf, wirkt erst nach Freigabe. */
export const POST = route(async ({ req, ctx }) => applySimulationInsight(ctx, await readBody(req, insightSchema)), { permission: "setter.manage" });
