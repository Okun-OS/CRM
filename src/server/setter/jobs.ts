import "server-only";
import { registerJobHandler } from "@/server/jobs/queue";
import { followupJob, leadReceivedJob, maintenanceJob, sendJob } from "./engine";
import { replyJob } from "./reply";
import { noShowJob, reminderJob } from "./booking";
import { templateSubmitJob, templateSyncJob } from "./templates";

/** Alle Jobs des WhatsApp-Setters. Wird vom Worker (und in Tests) einmal geladen. */
export function registerSetterJobs(): void {
  registerJobHandler("setter.leadReceived", async (payload) => {
    await leadReceivedJob(payload as { leadId: string });
  });
  registerJobHandler("setter.send", async (payload, job) => {
    await sendJob(payload as { messageId: string }, job);
  });
  registerJobHandler("setter.followup", async (payload) => {
    await followupJob(payload as { conversationId: string; since: string; step: number });
  });
  registerJobHandler("setter.reply", async (payload) => {
    await replyJob(payload as { conversationId: string });
  });
  registerJobHandler("setter.reminder", async (payload) => {
    await reminderJob(payload as { meetingId: string });
  });
  registerJobHandler("setter.noShow", async (payload) => {
    await noShowJob(payload as { meetingId: string });
  });
  registerJobHandler("setter.templateSubmit", async (payload, job) => {
    await templateSubmitJob(payload as { templateId: string }, job);
  });
  registerJobHandler("setter.templateSync", async (payload) => {
    await templateSyncJob(payload as { templateId: string; n?: number });
  });
  registerJobHandler("setter.maintenance", async () => {
    await maintenanceJob();
  });
}
