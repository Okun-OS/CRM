import { route } from "@/lib/api/route";
import { getConversation } from "@/server/setter/inbox";

export const GET = route<{ id: string }>(async ({ ctx, params }) => getConversation(ctx, params.id), { permission: "setter.read" });
