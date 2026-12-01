import { z } from "zod";
import { route, readBody } from "@/lib/api/route";
import { selectCalendar } from "@/server/setter/calendar/settings";

/** Kalender wählen, in den der Setter Termine bucht. */
export const POST = route<{ id: string }>(
  async ({ req, ctx, params }) => selectCalendar(ctx, params.id, await readBody(req, z.object({ calendarId: z.string() }))),
  { permission: "setter.manage" },
);
