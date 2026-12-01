import { route } from "@/lib/api/route";
import { markConversationRead } from "@/server/setter/inbox";

export const POST = route<{ id: string }>(async ({ ctx, params }) => markConversationRead(ctx, params.id), { permission: "setter.read" });
