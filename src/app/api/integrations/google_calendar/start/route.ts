import { calendarOAuthStartHandler } from "@/server/setter/calendar/oauth-http";

/** Google Kalender verbinden: Weiterleitung zur Anmeldung bei Google (state signiert, an die Sitzung gebunden). */
export const dynamic = "force-dynamic";

export const GET = calendarOAuthStartHandler("GOOGLE");
