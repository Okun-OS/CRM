import { z } from "zod";
import { route, readBody } from "@/lib/api/route";
import { saveSetterDraft } from "@/server/setter/config";

/** Entwurf speichern — wirkt erst nach Freigabe. */
export const PUT = route(
  async ({ req, ctx }) => saveSetterDraft(ctx, await readBody(req, z.object({ definition: z.unknown(), expectedRevision: z.number().int() }))),
  { permission: "setter.manage", rateLimit: { scope: "setter.draft", limit: 120, windowMs: 60_000 } },
);
