import { route, readBody } from "@/lib/api/route";
import { simulationStartSchema } from "@/lib/setter/simulation";
import { listSimulationRuns, startSimulation } from "@/server/setter/simulation";

export const GET = route(async ({ ctx }) => listSimulationRuns(ctx), { permission: "setter.read" });
export const POST = route(async ({ req, ctx }) => startSimulation(ctx, await readBody(req, simulationStartSchema)), {
  permission: "setter.manage",
  rateLimit: { scope: "setter.simulation_start", limit: 60, windowMs: 60 * 60_000 },
});
