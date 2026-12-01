import { calendarOAuthCallbackHandler } from "@/server/setter/calendar/oauth-http";

/**
 * Rückruf nach der Anmeldung bei Google. Diese Adresse wird im OAuth-Client
 * als autorisierte Weiterleitungs-URI eingetragen; danach geht es zurück zu
 * /settings/integrations/calendar?connect=ok|failed.
 */
export const dynamic = "force-dynamic";

export const GET = calendarOAuthCallbackHandler("GOOGLE");
