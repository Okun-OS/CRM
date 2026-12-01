import { route, readBody } from "@/lib/api/route";
import { simulationTurnSchema } from "@/lib/setter/simulation";
import { simulateTurn } from "@/server/setter/simulation";

/** Nachricht des Testleads — dieselbe KI und dieselben Schutzregeln wie im Echtbetrieb, ohne Außenwirkung. */
export const POST = route<{ id: string }>(async ({ req, ctx, params }) => simulateTurn(ctx, params.id, await readBody(req, simulationTurnSchema)), {
  permission: "setter.manage",
  rateLimit: { scope: "setter.simulation_turn", limit: 120, windowMs: 60 * 60_000 },
});
