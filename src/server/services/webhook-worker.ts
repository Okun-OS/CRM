import "server-only";
import { prisma } from "@/lib/db";
import { logError, logInfo } from "@/lib/logger";
import { processDueWebhookDeliveries } from "./webhooks";
import { purgeExpiredIdempotencyRecords } from "@/server/mailwin/idempotency";
import { announceDueNextActions } from "@/server/mailwin/webhooks";
import { pollDueMetaPages, processDueMetaLeads } from "./meta-leads";
import { runDueJobs } from "@/server/jobs/queue";
import { registerSetterJobs } from "@/server/setter/jobs";
import { maintenanceJob as setterMaintenance } from "@/server/setter/engine";
import { runWeeklySetterReports } from "@/server/setter/analytics";
import { refreshExpiringWhatsAppTokens } from "@/server/setter/whatsapp/connections";

/**
 * Hintergrundarbeit im Serverprozess.
 *
 * Webhook-Zustellungen (vor allem an Mailwin) sollen nicht davon abhängen, ob
 * jemand einen externen Cron eingerichtet hat: Fällige Zustellungen werden
 * alle 15 Sekunden versucht (ebenso Meta-Leads, deren Abholen gescheitert
 * ist), fällig gewordene nächste Aktionen jede Minute an
 * Mailwin gemeldet (`lead.next_action_due`), abgelaufene Idempotenz-Einträge
 * und alte Aufrufprotokolle einmal pro Stunde entfernt.
 *
 * Mehrere Instanzen stören sich nicht: Jede Zustellung wird vor dem Senden
 * reserviert (`claim` in webhooks.ts) und nur einmal verschickt.
 * Abschalten mit `WEBHOOK_WORKER=off`.
 */
const DELIVERY_INTERVAL_MS = 15_000;
const DUE_INTERVAL_MS = 60_000;
const MAINTENANCE_INTERVAL_MS = 60 * 60_000;
const SETTER_MAINTENANCE_MS = 5 * 60_000;
/** Wochenbericht des Setters: stündlich prüfen, ob er fällig ist (Montag, je Zeitzone, einmal je Woche). */
const SETTER_REPORT_MS = 60 * 60_000;
/** Aufrufprotokolle der Integrationen werden 30 Tage aufbewahrt. */
export const REQUEST_LOG_RETENTION_MS = 30 * 24 * 60 * 60_000;

const state = globalThis as unknown as { okunWebhookWorker?: boolean };

export function startWebhookWorker(): void {
  if (state.okunWebhookWorker) return;
  state.okunWebhookWorker = true;
  registerSetterJobs();

  let delivering = false;
  const deliver = async () => {
    if (delivering) return;
    delivering = true;
    try {
      await processDueWebhookDeliveries(100);
    } catch (error) {
      logError("webhook_worker.delivery_failed", error);
    }
    try {
      // Job-Warteschlange (WhatsApp-Setter: Versand, Antworten, Follow-ups …).
      await runDueJobs(50);
    } catch (error) {
      logError("webhook_worker.jobs_failed", error);
    }
    try {
      // Eigener Abgleich mit Meta (je Seite alle 5 Minuten), falls Webhooks ausbleiben.
      await pollDueMetaPages();
    } catch (error) {
      logError("webhook_worker.meta_poll_failed", error);
    }
    try {
      // Meta-Leads aus Abgleich und Import sowie solche, deren Abholen beim
      // ersten Mal gescheitert ist.
      await processDueMetaLeads();
    } catch (error) {
      logError("webhook_worker.meta_leads_failed", error);
    } finally {
      delivering = false;
    }
  };

  let announcing = false;
  const announce = async () => {
    if (announcing) return;
    announcing = true;
    try {
      await announceDueNextActions();
    } catch (error) {
      logError("webhook_worker.due_failed", error);
    } finally {
      announcing = false;
    }
  };

  setInterval(() => void deliver(), DELIVERY_INTERVAL_MS).unref();
  setInterval(() => void announce(), DUE_INTERVAL_MS).unref();
  setInterval(() => void runMaintenance().catch((error) => logError("webhook_worker.maintenance_failed", error)), MAINTENANCE_INTERVAL_MS).unref();
  // WhatsApp-Setter: hängende Sendungen alle 5 Minuten aufräumen (nie nachsenden).
  setInterval(() => void setterMaintenance().catch((error) => logError("webhook_worker.setter_maintenance_failed", error)), SETTER_MAINTENANCE_MS).unref();
  setInterval(() => void runWeeklySetterReports().catch((error) => logError("webhook_worker.setter_report_failed", error)), SETTER_REPORT_MS).unref();
  // 60-Tage-Schlüssel eigener WhatsApp-Nummern rechtzeitig erneuern.
  setInterval(() => void refreshExpiringWhatsAppTokens().catch((error) => logError("webhook_worker.whatsapp_token_refresh_failed", error)), SETTER_REPORT_MS).unref();
  logInfo("webhook_worker.started", { intervalMs: DELIVERY_INTERVAL_MS });
}

export async function runMaintenance(now = new Date()): Promise<{ idempotency: number; requestLogs: number }> {
  const idempotency = await purgeExpiredIdempotencyRecords(now);
  const requestLogs = (
    await prisma.integrationRequestLog.deleteMany({
      where: { createdAt: { lt: new Date(now.getTime() - REQUEST_LOG_RETENTION_MS) } },
    })
  ).count;
  return { idempotency, requestLogs };
}
