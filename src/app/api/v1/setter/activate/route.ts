import { route } from "@/lib/api/route";
import { activateSetter } from "@/server/setter/config";

export const POST = route(async ({ ctx }) => activateSetter(ctx), { permission: "setter.manage" });
