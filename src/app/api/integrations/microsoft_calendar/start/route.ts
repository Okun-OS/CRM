import { calendarOAuthStartHandler } from "@/server/setter/calendar/oauth-http";

/** Outlook / Microsoft 365 verbinden: Weiterleitung zur Anmeldung bei Microsoft (state signiert, an die Sitzung gebunden). */
export const dynamic = "force-dynamic";

export const GET = calendarOAuthStartHandler("MICROSOFT");
