import { z } from "zod";
import { route, readBody } from "@/lib/api/route";
import { deleteTemplate, updateTemplate } from "@/server/setter/templates";

const updateInput = z.object({
  body: z.string().trim().min(1).max(1024),
  category: z.enum(["marketing", "utility", "authentication"]).optional(),
  purpose: z.string().max(40).optional(),
});

/** Bearbeiten — genehmigte Vorlagen bekommen eine neue Version. */
export const PATCH = route<{ id: string }>(async ({ req, ctx, params }) => updateTemplate(ctx, params.id, await readBody(req, updateInput)), { permission: "setter.manage" });
export const DELETE = route<{ id: string }>(async ({ ctx, params }) => deleteTemplate(ctx, params.id), { permission: "setter.manage" });
