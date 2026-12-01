import { route } from "@/lib/api/route";
import { createSandboxConnection } from "@/server/setter/whatsapp/connections";

/** Testverbindung anlegen — keine echte Zustellung. */
export const POST = route(async ({ ctx }) => createSandboxConnection(ctx), { permission: "setter.manage" });
