import { route, readBody } from "@/lib/api/route";
import { createTemplate, listTemplates, templateInput } from "@/server/setter/templates";

export const GET = route(async ({ ctx }) => listTemplates(ctx), { permission: "setter.read" });
export const POST = route(async ({ req, ctx }) => createTemplate(ctx, await readBody(req, templateInput)), { permission: "setter.manage" });
