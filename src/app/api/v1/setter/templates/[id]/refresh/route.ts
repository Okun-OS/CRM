import { route } from "@/lib/api/route";
import { refreshTemplateStatus } from "@/server/setter/templates";

export const POST = route<{ id: string }>(async ({ ctx, params }) => refreshTemplateStatus(ctx, params.id), {
  permission: "setter.manage",
  rateLimit: { scope: "setter.template_refresh", limit: 60, windowMs: 60 * 60_000 },
});
