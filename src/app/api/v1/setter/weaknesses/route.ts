import { route } from "@/lib/api/route";
import { parseWeaknessQuery, setterWeaknesses } from "@/server/setter/analytics";

/** Schwachstellenanalyse des WhatsApp-Setters (Leitfaden §9.4) — `?days=` (7–180, Standard 30). */
export const GET = route(
  async ({ ctx, url }) => setterWeaknesses(ctx.organizationId, parseWeaknessQuery(url.searchParams)),
  { permission: "setter.read" },
);
