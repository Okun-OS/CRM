import { route } from "@/lib/api/route";
import { listMemberActivity } from "@/server/services/member-activity";

/** Was ein Mitglied im CRM getan hat (Audit-Log und erfasste Aktivitäten). */
export const GET = route<{ id: string }>(
  async ({ ctx, params, url }) => listMemberActivity(ctx, params.id, Object.fromEntries(url.searchParams.entries())),
  { permission: "audit.read" },
);
