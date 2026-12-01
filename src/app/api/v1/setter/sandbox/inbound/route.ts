import { z } from "zod";
import { route, readBody } from "@/lib/api/route";
import { sandboxInbound } from "@/server/setter/inbound";

const input = z.object({
  conversationId: z.string().optional(),
  phone: z.string().trim().max(40).optional(),
  name: z.string().trim().max(120).optional(),
  text: z.string().trim().min(1).max(4096),
});

/** Testmodus: eingehende Nachricht über die Testverbindung simulieren (gleiche Verarbeitung wie der Webhook). */
export const POST = route(async ({ req, ctx }) => sandboxInbound(ctx, await readBody(req, input)), {
  permission: "setter.manage",
  rateLimit: { scope: "setter.sandbox_inbound", limit: 60, windowMs: 60_000 },
});
