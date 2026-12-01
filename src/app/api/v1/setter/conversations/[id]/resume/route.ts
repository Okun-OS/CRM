import { route } from "@/lib/api/route";
import { resumeAi } from "@/server/setter/inbox";

export const POST = route<{ id: string }>(async ({ ctx, params }) => resumeAi(ctx, params.id), { permission: "whatsapp.send" });
