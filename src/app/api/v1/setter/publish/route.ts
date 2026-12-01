import { route } from "@/lib/api/route";
import { publishSetter } from "@/server/setter/config";

/** Entwurf als neue Version freigeben (nur ohne Blocker). */
export const POST = route(async ({ ctx }) => publishSetter(ctx), { permission: "setter.manage" });
