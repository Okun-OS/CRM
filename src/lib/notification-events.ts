import type { Permission } from "@/lib/rbac";

/**
 * Worüber das CRM benachrichtigt — und auf welchem Weg.
 *
 * Je Person und Arbeitsbereich lässt sich jedes Ereignis für die Glocke im
 * CRM, für Push-Nachrichten (Handy, Rechner) und — wo es eine gibt — für
 * eine E-Mail an- und abschalten. Ohne
 * eigene Einstellung gelten die Voreinstellungen hier. Die Liste wird von
 * Server und Oberfläche gemeinsam genutzt.
 */

export const NOTIFICATION_EVENT_KEYS = [
  "META_LEAD_OWN",
  "META_LEAD_ALL",
  "REPLY_RECEIVED",
  "TASK_ASSIGNED",
  "TASK_DUE",
  "MEETING_UPCOMING",
  "DEAL_ASSIGNED",
  "MENTION",
  "IMPORT_COMPLETED",
  "WORKFLOW_FAILED",
  "SETTER_HANDOVER",
  "SETTER_HOT_LEAD",
  "SETTER_INBOUND",
  "SETTER_APPOINTMENT",
  "SETTER_TEMPLATE",
  "SETTER_REPORT",
] as const;

export type NotificationEventKey = (typeof NOTIFICATION_EVENT_KEYS)[number];

export type NotificationChannels = { inApp: boolean; push: boolean; email: boolean };

export type NotificationEvent = {
  key: NotificationEventKey;
  group: string;
  label: string;
  description: string;
  defaults: NotificationChannels;
  /**
   * Gibt es für dieses Ereignis eine E-Mail? Bisher nur bei Meta-Leads (die
   * ausführliche Lead-Mail mit Kontaktdaten und Antworten).
   */
  email?: boolean;
  /** Nur anbieten, wenn die Rolle der Person das erlaubt. */
  permission?: Permission;
};

export const NOTIFICATION_EVENTS: NotificationEvent[] = [
  {
    key: "META_LEAD_OWN",
    group: "Leads",
    label: "Neuer eigener Meta-Lead",
    description: "Formular-Einsendung aus Facebook oder Instagram, bei der man selbst als verantwortlich eingetragen ist.",
    defaults: { inApp: true, push: true, email: false },
    email: true,
  },
  {
    key: "META_LEAD_ALL",
    group: "Leads",
    label: "Jeder neue Meta-Lead",
    description: "Auch Leads, die anderen im Team gehören. Für alle, die eingehende Anfragen im Blick behalten.",
    defaults: { inApp: false, push: false, email: false },
    email: true,
    permission: "leads.read",
  },
  {
    key: "REPLY_RECEIVED",
    group: "Akquise",
    label: "Antwort aus der Akquise",
    description: "Ein Prospect hat geantwortet, und es braucht eine Entscheidung, wie es weitergeht.",
    defaults: { inApp: true, push: true, email: false },
    permission: "outreach.replies",
  },
  {
    key: "TASK_ASSIGNED",
    group: "Aufgaben & Termine",
    label: "Aufgabe zugewiesen",
    description: "Jemand oder eine Automation hat eine Aufgabe übertragen.",
    defaults: { inApp: true, push: true, email: false },
  },
  {
    key: "TASK_DUE",
    group: "Aufgaben & Termine",
    label: "Aufgabe fällig",
    description: "Eine eigene Aufgabe ist fällig oder überfällig.",
    defaults: { inApp: true, push: false, email: false },
  },
  {
    key: "MEETING_UPCOMING",
    group: "Aufgaben & Termine",
    label: "Zu einem Termin eingeladen",
    description: "Als Teilnehmer zu einem Termin eingetragen.",
    defaults: { inApp: true, push: false, email: false },
  },
  {
    key: "DEAL_ASSIGNED",
    group: "Vertrieb",
    label: "Deal zugewiesen",
    description: "Ein Deal wurde übertragen.",
    defaults: { inApp: true, push: false, email: false },
  },
  {
    key: "MENTION",
    group: "Vertrieb",
    label: "Vorschläge und Hinweise",
    description: "Hinweise zu eigenen Deals und Kontakten, etwa von Mailwin oder aus Workflows.",
    defaults: { inApp: true, push: false, email: false },
  },
  {
    key: "SETTER_HANDOVER",
    group: "WhatsApp-Setter",
    label: "Gespräch braucht einen Menschen",
    description: "Der Setter übergibt ein WhatsApp-Gespräch (Wunsch, Beschwerde, fehlendes Wissen, Übergabepunkt …).",
    defaults: { inApp: true, push: true, email: false },
    permission: "setter.read",
  },
  {
    key: "SETTER_HOT_LEAD",
    group: "WhatsApp-Setter",
    label: "Hot Lead",
    description: "Ein Lead ist qualifiziert, hat aber noch keinen Termin.",
    defaults: { inApp: true, push: true, email: false },
    permission: "setter.read",
  },
  {
    key: "SETTER_INBOUND",
    group: "WhatsApp-Setter",
    label: "Neue WhatsApp-Nachricht",
    description: "Ein Lead schreibt in einem Gespräch, das ein Mensch führt.",
    defaults: { inApp: true, push: true, email: false },
    permission: "setter.read",
  },
  {
    key: "SETTER_APPOINTMENT",
    group: "WhatsApp-Setter",
    label: "Termin über WhatsApp",
    description: "Ein Termin wurde gebucht, abgesagt oder verschoben.",
    defaults: { inApp: true, push: true, email: false },
    permission: "setter.read",
  },
  {
    key: "SETTER_TEMPLATE",
    group: "WhatsApp-Setter",
    label: "Vorlage geprüft",
    description: "Meta hat eine WhatsApp-Vorlage genehmigt, abgelehnt oder pausiert.",
    defaults: { inApp: true, push: false, email: false },
    permission: "setter.manage",
  },
  {
    key: "SETTER_REPORT",
    group: "WhatsApp-Setter",
    label: "Wochenbericht",
    description: "Die Kennzahlen des Setters der Vorwoche, montags.",
    defaults: { inApp: true, push: false, email: false },
    permission: "setter.manage",
  },
  {
    key: "IMPORT_COMPLETED",
    group: "System",
    label: "Import abgeschlossen",
    description: "Ein selbst gestarteter Import ist fertig.",
    defaults: { inApp: true, push: false, email: false },
  },
  {
    key: "WORKFLOW_FAILED",
    group: "System",
    label: "Workflow fehlgeschlagen",
    description: "Ein Workflow konnte nicht ausgeführt werden.",
    defaults: { inApp: true, push: false, email: false },
  },
];

export function notificationEvent(key: string): NotificationEvent | undefined {
  return NOTIFICATION_EVENTS.find((event) => event.key === key);
}

/** Die gespeicherte Benachrichtigungsart (NotificationType) → einstellbares Ereignis. */
export function eventForNotificationType(type: string): NotificationEventKey | null {
  if (type === "LEAD_RECEIVED") return "META_LEAD_OWN";
  return (NOTIFICATION_EVENT_KEYS as readonly string[]).includes(type) ? (type as NotificationEventKey) : null;
}
