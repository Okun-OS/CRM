/** Sperrgründe, Status und Zustände mit ihren Texten in der Oberfläche (Leitfaden §5.4). */

export const BLOCK_REASONS = {
  no_opt_in: "Kein gültiges WhatsApp-Opt-in",
  opted_out: "Opt-out bzw. Widerruf – keine erneute Kontaktaufnahme",
  contact_stop: "Kontaktstopp aktiv",
  suppressed: "Rufnummer steht auf der Sperrliste",
  test_lead: "Testlead – nur isolierte Simulation",
  duplicate: "Dublette – keine erneute Erstnachricht",
  no_phone: "Keine gültige Mobilnummer",
  no_connection: "Keine verbundene WhatsApp-Rufnummer",
  connection_not_live_ready: "WhatsApp-Live-Adapter ist nicht konfiguriert",
  template_missing: "Keine WhatsApp-Vorlage hinterlegt",
  template_not_approved: "Vorlage ist nicht genehmigt (abgelehnt, pausiert oder in Prüfung)",
  window_closed: "24-Stunden-Fenster abgelaufen – nur genehmigte Vorlagen zulässig",
  setter_inactive: "Setter ist nicht aktiv",
  campaign_disabled: "Setter ist für diese Kampagne deaktiviert",
  source_disabled: "Diese Quelle ist nicht als Auslöser aktiviert",
  ai_paused: "KI für diesen Chat pausiert – Mensch übernimmt",
  global_stop: "Globaler Not-Aus aktiv",
  replied: "Lead hat geantwortet – Follow-up neu bewertet",
  booked: "Termin gebucht – Sequenz beendet",
  stale: "Veraltet – wird nicht nachgesendet",
  claims_unapproved: "Enthält nicht freigegebene Aussagen (Preis, Rabatt, Garantie) – an Mensch übergeben",
  tenant_suspended: "Unternehmenskonto gesperrt",
  conversation_closed: "Gespräch geschlossen",
  appointment_changed: "Termin abgesagt oder umgebucht",
  quiet_hours: "Nachtruhe (22–7 Uhr) – wird am Morgen gesendet",
  appointment_upcoming: "Lead hat bereits einen neuen Termin",
  appointment_not_upcoming: "Termin liegt nicht mehr in der Zukunft oder wurde abgesagt",
} as const;

export type BlockReason = keyof typeof BLOCK_REASONS;

export function blockReasonLabel(code: string | null | undefined): string {
  return (code && BLOCK_REASONS[code as BlockReason]) || code || "";
}

export const MESSAGE_STATUS_LABELS: Record<string, string> = {
  QUEUED: "Geplant",
  SENDING: "Wird gesendet",
  SENT: "Gesendet",
  DELIVERED: "Zugestellt",
  READ: "Gelesen",
  FAILED: "Fehlgeschlagen",
  CANCELLED: "Storniert",
  BLOCKED: "Blockiert",
};

export const AI_STATE_LABELS: Record<string, string> = {
  ACTIVE: "KI aktiv",
  PAUSED: "KI pausiert (Mensch übernimmt)",
  STOPPED: "Gestoppt (Opt-out/Kontaktstopp)",
};

export const PURPOSE_LABELS: Record<string, string> = {
  first_message: "Erstnachricht",
  followup: "Follow-up",
  reply: "Antwort",
  manual: "Manuell",
  booking_confirmation: "Terminbestätigung",
  reminder: "Terminerinnerung",
  handover: "Übergabe",
  inbound: "Eingang",
  no_show_followup: "No-Show-Nachfassen",
  reactivation: "Reaktivierung",
};

export const TEMPLATE_STATUS_LABELS: Record<string, string> = {
  DRAFT: "Entwurf",
  SUBMITTED: "In Prüfung",
  APPROVED: "Genehmigt",
  REJECTED: "Abgelehnt",
  PAUSED: "Pausiert",
  DISABLED: "Deaktiviert",
};

export const TEMPLATE_PURPOSES: Record<string, string> = {
  first_message: "Erstnachricht",
  followup: "Follow-up",
  reminder: "Terminerinnerung",
  booking_confirmation: "Terminbestätigung",
  no_show: "No-Show-Nachfassen",
  reactivation: "Reaktivierung",
};

/** Unternehmensinitiierte Zwecke: nur in Geschäftszeiten, nur mit Vorlage außerhalb des Fensters. */
export const COMPANY_INITIATED = ["first_message", "followup", "reminder", "no_show_followup", "reactivation"] as const;
/** Kontaktversuche zählen gegen das Tageslimit. */
export const CONTACT_ATTEMPTS = ["first_message", "followup", "no_show_followup", "reactivation"] as const;
/** KI-Nachrichten: werden bei Übernahme durch einen Menschen storniert. */
export const AI_PURPOSES = ["first_message", "followup", "reply", "reminder", "no_show_followup", "reactivation", "booking_confirmation"] as const;

export const TEST_MODE_NOTE = "Testmodus – keine echte Zustellung";
export const TEST_CALENDAR_NOTE = "Testkalender – kein echter Termin";
