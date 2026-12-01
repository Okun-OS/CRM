import { route } from "@/lib/api/route";
import { createSandboxCalendar } from "@/server/setter/calendar/settings";

/** Testkalender anlegen – kein echter Termin. */
export const POST = route(async ({ ctx }) => createSandboxCalendar(ctx), { permission: "setter.manage" });
