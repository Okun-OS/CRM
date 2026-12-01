/**
 * WhatsApp-Verbindung des Setters: Gründe, Texte und Adressen, die Server und
 * Oberfläche gemeinsam brauchen (Leitfaden §11.2, §5.3). Ohne Geheimnisse.
 */

/** Einstellungsseite, auf die der Embedded Signup zurückführt. */
export const WA_SETTINGS_PATH = "/settings/integrations/whatsapp";
/** Startet den Embedded Signup: erzeugt den signierten `state` und leitet zur Signup-Seite. */
export const WA_SIGNUP_START_PATH = "/api/integrations/whatsapp/signup/start";
/** Signup-Seite (eigene CSP) und Abschluss per POST. */
export const WA_SIGNUP_PATH = "/api/integrations/whatsapp/signup";
/** Webhook für eingehende Nachrichten und Status — in der Meta-App einzutragen. */
export const WA_WEBHOOK_PATH = "/api/webhooks/whatsapp";

export const SANDBOX_CONNECTION_LABEL = "Testverbindung – keine echte Zustellung";

/** Gründe, aus denen der Embedded Signup scheitert — landen als `reason` in der Rückleitung. */
export const SIGNUP_FAILURES = {
  state: "Der Verbindungsversuch ist abgelaufen oder ungültig. Bitte starten Sie ihn hier neu.",
  session: "Der Verbindungsversuch gehört zu einer anderen Anmeldung oder einem anderen Arbeitsbereich. Bitte starten Sie ihn hier neu.",
  not_configured:
    "WhatsApp ist auf dem Server noch nicht vollständig eingerichtet (META_APP_ID, META_APP_SECRET, WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID).",
  permission:
    "Meta hat nicht alle nötigen Berechtigungen erteilt. Bitte erneut verbinden, im Meta-Fenster Ihr WhatsApp-Konto auswählen und alle Berechtigungen erlauben.",
  waba_mismatch:
    "Das gewählte WhatsApp-Konto oder die Rufnummer wurde bei Meta nicht für das CRM freigegeben. Bitte erneut verbinden und genau dieses Konto auswählen.",
  exchange: "Der Austausch mit Meta ist fehlgeschlagen. Bitte versuchen Sie es in ein paar Minuten erneut.",
  taken: "Diese Rufnummer ist bereits mit einem anderen Arbeitsbereich verbunden. Dort muss sie zuerst getrennt werden.",
} as const;

export type WhatsAppSignupFailure = keyof typeof SIGNUP_FAILURES;

/** Abbruch im Meta-Fenster — kein Fehler des Servers, aber ebenfalls eine Rückmeldung. */
export const SIGNUP_CANCELLED_TEXT = "Die Verbindung wurde im Meta-Fenster abgebrochen. Sie können es jederzeit erneut versuchen.";

export function signupFailureText(reason: string | null | undefined): string {
  if (reason === "cancelled") return SIGNUP_CANCELLED_TEXT;
  return (reason && SIGNUP_FAILURES[reason as WhatsAppSignupFailure]) || "Die Verbindung mit WhatsApp ist fehlgeschlagen.";
}

/** Rückleitung ins Integrationscenter nach dem Signup (`?provider=whatsapp&connect=ok|failed&reason=…`). */
export function signupResultPath(result: { ok: true } | { ok: false; reason: string }): string {
  const query = new URLSearchParams({ provider: "whatsapp", connect: result.ok ? "ok" : "failed" });
  if (!result.ok) query.set("reason", result.reason);
  return `${WA_SETTINGS_PATH}?${query.toString()}`;
}

/** Qualitätsbewertung der Rufnummer bei Meta. */
export const QUALITY_RATING_LABELS: Record<string, { label: string; tone: "success" | "warning" | "danger" | "neutral" }> = {
  GREEN: { label: "Hoch", tone: "success" },
  YELLOW: { label: "Mittel", tone: "warning" },
  RED: { label: "Niedrig", tone: "danger" },
  UNKNOWN: { label: "Noch keine", tone: "neutral" },
  NA: { label: "Noch keine", tone: "neutral" },
};

/** Prüfstatus des Anzeigenamens. */
export const NAME_STATUS_LABELS: Record<string, string> = {
  APPROVED: "Genehmigt",
  AVAILABLE_WITHOUT_REVIEW: "Ohne Prüfung nutzbar",
  PENDING_REVIEW: "In Prüfung",
  DECLINED: "Abgelehnt",
  EXPIRED: "Abgelaufen",
  NON_EXISTS: "Nicht vorhanden",
  NONE: "Nicht vorhanden",
};

/** Status der Rufnummer in der WhatsApp Cloud API. */
export const NUMBER_STATUS_LABELS: Record<string, string> = {
  CONNECTED: "Registriert",
  PENDING: "Registrierung ausstehend",
  DISCONNECTED: "Nicht registriert",
  FLAGGED: "Markiert",
  RESTRICTED: "Eingeschränkt",
  RATE_LIMITED: "Gedrosselt",
  BANNED: "Gesperrt",
  MIGRATED: "Umgezogen",
  DELETED: "Gelöscht",
  UNVERIFIED: "Nicht bestätigt",
};
