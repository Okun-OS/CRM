import { calendarOAuthCallbackHandler } from "@/server/setter/calendar/oauth-http";

/**
 * Rückruf nach der Anmeldung bei Microsoft. Diese Adresse wird in der
 * App-Registrierung als Umleitungs-URI (Web) eingetragen; danach geht es
 * zurück zu /settings/integrations/calendar?connect=ok|failed.
 */
export const dynamic = "force-dynamic";

export const GET = calendarOAuthCallbackHandler("MICROSOFT");
