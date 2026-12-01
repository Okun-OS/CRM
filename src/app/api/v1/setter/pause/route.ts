import { route } from "@/lib/api/route";
import { pauseSetter } from "@/server/setter/config";

/** Versand pausieren: geplante KI-Nachrichten werden storniert. */
export const POST = route(async ({ ctx }) => pauseSetter(ctx), { permission: "setter.manage" });
