import { route, readBody } from "@/lib/api/route";
import {
  getMemberNotificationSettings,
  notificationSettingsSchema,
  updateMemberNotificationSettings,
} from "@/server/services/notification-preferences";

/** Benachrichtigungs-Einstellungen eines Mitglieds (Administration). */
export const GET = route<{ id: string }>(async ({ ctx, params }) => getMemberNotificationSettings(ctx, params.id), {
  permission: "users.manage",
});

export const PUT = route<{ id: string }>(
  async ({ req, ctx, params }) => updateMemberNotificationSettings(ctx, params.id, await readBody(req, notificationSettingsSchema)),
  { permission: "users.manage" },
);
