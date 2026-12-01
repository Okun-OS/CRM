import { route } from "@/lib/api/route";
import { getSetterOverview } from "@/server/setter/config";

/** Setter: Entwurf, Prüfung, Versionen, Verbindung, Bereitschaft. */
export const GET = route(async ({ ctx }) => getSetterOverview(ctx), { permission: "setter.read" });
