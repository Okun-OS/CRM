import { z } from "zod";
import { route, readBody } from "@/lib/api/route";
import { assignConversation } from "@/server/setter/inbox";

export const POST = route<{ id: string }>(
  async ({ req, ctx, params }) => assignConversation(ctx, params.id, (await readBody(req, z.object({ userId: z.string().nullable() }))).userId),
  { permission: "whatsapp.send" },
);
