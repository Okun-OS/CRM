import { route } from "@/lib/api/route";
import { submitTemplate } from "@/server/setter/templates";

/** Bei Meta einreichen (im Testmodus sofort genehmigt). */
export const POST = route<{ id: string }>(async ({ ctx, params }) => submitTemplate(ctx, params.id), {
  permission: "setter.manage",
  rateLimit: { scope: "setter.template_submit", limit: 20, windowMs: 60 * 60_000 },
});
