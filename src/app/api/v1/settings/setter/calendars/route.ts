import { route } from "@/lib/api/route";
import { getCalendarSettings } from "@/server/setter/calendar/settings";

/** Kalender-Verbindungen des Setters und Stand der Einrichtung — ohne Zugangsdaten. */
export const GET = route(async ({ ctx }) => getCalendarSettings(ctx), { permission: "setter.read" });
