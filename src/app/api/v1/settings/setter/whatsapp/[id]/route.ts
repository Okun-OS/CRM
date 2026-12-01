import { route } from "@/lib/api/route";
import { disconnectWaConnection } from "@/server/setter/whatsapp/connections";

/** Live-Verbindung trennen bzw. Testverbindung entfernen. */
export const DELETE = route<{ id: string }>(async ({ ctx, params }) => disconnectWaConnection(ctx, params.id), {
  permission: "setter.manage",
});
