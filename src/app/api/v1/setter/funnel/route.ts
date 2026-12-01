import { route } from "@/lib/api/route";
import { parsePeriodQuery, setterFunnel } from "@/server/setter/analytics";

/** Gesprächs-Funnel des WhatsApp-Setters (Leitfaden §9.2) — `?from=&to=`, Standard: letzte 30 Tage. */
export const GET = route(async ({ ctx, url }) => setterFunnel(ctx.organizationId, parsePeriodQuery(url.searchParams)), {
  permission: "setter.read",
});
