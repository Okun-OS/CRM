import { route } from "@/lib/api/route";
import { listWritableCalendars } from "@/server/setter/calendar/settings";

/** Beschreibbare Kalender des verbundenen Kontos (Standard- bzw. Hauptkalender zuerst). */
export const GET = route<{ id: string }>(async ({ ctx, params }) => listWritableCalendars(ctx, params.id), {
  permission: "setter.read",
});
