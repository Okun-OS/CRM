import { route } from "@/lib/api/route";
import { closeConversation } from "@/server/setter/inbox";

export const POST = route<{ id: string }>(async ({ ctx, params }) => closeConversation(ctx, params.id), { permission: "whatsapp.send" });
