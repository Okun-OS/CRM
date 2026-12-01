import { route } from "@/lib/api/route";
import { disconnectCalendar } from "@/server/setter/calendar/settings";

/** Kalender trennen: Zugangsdaten löschen, keine neuen Buchungen mehr. */
export const DELETE = route<{ id: string }>(async ({ ctx, params }) => disconnectCalendar(ctx, params.id), {
  permission: "setter.manage",
});
