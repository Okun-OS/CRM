import { route } from "@/lib/api/route";
import { parsePeriodQuery, setterMetrics } from "@/server/setter/analytics";

/** Kennzahlen des WhatsApp-Setters (Leitfaden §9.1) — `?from=&to=`, Standard: letzte 30 Tage. */
export const GET = route(async ({ ctx, url }) => setterMetrics(ctx.organizationId, parsePeriodQuery(url.searchParams)), {
  permission: "setter.read",
});
