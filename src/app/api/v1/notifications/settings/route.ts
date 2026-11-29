import { route, readBody } from "@/lib/api/route";
import {
  getMyNotificationSettings,
  notificationSettingsSchema,
  updateMyNotificationSettings,
} from "@/server/services/notification-preferences";

/** Eigene Benachrichtigungs-Einstellungen: je Ereignis Glocke und Push. */
export const GET = route(async ({ ctx }) => getMyNotificationSettings(ctx));

export const PUT = route(async ({ req, ctx }) => updateMyNotificationSettings(ctx, await readBody(req, notificationSettingsSchema)));
