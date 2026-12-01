import { route, readBody } from "@/lib/api/route";
import { simulationFeedbackSchema } from "@/lib/setter/simulation";
import { getSimulationRun, rateSimulation } from "@/server/setter/simulation";

export const GET = route<{ id: string }>(async ({ ctx, params }) => getSimulationRun(ctx, params.id), { permission: "setter.read" });
/** Bewertung (1–5) und Korrekturen je Nachricht. */
export const PATCH = route<{ id: string }>(async ({ req, ctx, params }) => rateSimulation(ctx, params.id, await readBody(req, simulationFeedbackSchema)), {
  permission: "setter.manage",
});
