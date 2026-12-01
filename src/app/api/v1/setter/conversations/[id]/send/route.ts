import { route, readBody } from "@/lib/api/route";
import { manualMessageSchema, sendManualMessage } from "@/server/setter/inbox";

export const POST = route<{ id: string }>(async ({ req, ctx, params }) => sendManualMessage(ctx, params.id, await readBody(req, manualMessageSchema)), {
  permission: "whatsapp.send",
  rateLimit: { scope: "setter.manual_send", limit: 60, windowMs: 60_000 },
});
