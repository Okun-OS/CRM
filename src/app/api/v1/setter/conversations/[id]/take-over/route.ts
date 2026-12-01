import { route } from "@/lib/api/route";
import { takeOverConversation } from "@/server/setter/inbox";

export const POST = route<{ id: string }>(async ({ ctx, params }) => takeOverConversation(ctx, params.id), { permission: "whatsapp.send" });
