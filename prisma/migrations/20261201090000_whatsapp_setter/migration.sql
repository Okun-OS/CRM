-- CreateEnum
CREATE TYPE "SetterStatus" AS ENUM ('DRAFT', 'ACTIVE', 'PAUSED');

-- CreateEnum
CREATE TYPE "WaConnectionMode" AS ENUM ('LIVE', 'SANDBOX');

-- CreateEnum
CREATE TYPE "WaConnectionStatus" AS ENUM ('CONNECTED', 'DISCONNECTED', 'ERROR');

-- CreateEnum
CREATE TYPE "WaTemplateStatus" AS ENUM ('DRAFT', 'SUBMITTED', 'APPROVED', 'REJECTED', 'PAUSED', 'DISABLED');

-- CreateEnum
CREATE TYPE "WaAiState" AS ENUM ('ACTIVE', 'PAUSED', 'STOPPED');

-- CreateEnum
CREATE TYPE "WaConversationStatus" AS ENUM ('OPEN', 'CLOSED');

-- CreateEnum
CREATE TYPE "WaDirection" AS ENUM ('IN', 'OUT');

-- CreateEnum
CREATE TYPE "WaMessageStatus" AS ENUM ('QUEUED', 'SENDING', 'SENT', 'DELIVERED', 'READ', 'FAILED', 'CANCELLED', 'BLOCKED');

-- CreateEnum
CREATE TYPE "CalendarProvider" AS ENUM ('GOOGLE', 'MICROSOFT', 'SANDBOX');

-- CreateEnum
CREATE TYPE "JobStatus" AS ENUM ('PENDING', 'RUNNING', 'DONE', 'FAILED', 'CANCELLED');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "MeetingStatus" ADD VALUE 'NO_SHOW';
ALTER TYPE "MeetingStatus" ADD VALUE 'RESCHEDULED';

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "NotificationType" ADD VALUE 'SETTER_HANDOVER';
ALTER TYPE "NotificationType" ADD VALUE 'SETTER_HOT_LEAD';
ALTER TYPE "NotificationType" ADD VALUE 'SETTER_INBOUND';
ALTER TYPE "NotificationType" ADD VALUE 'SETTER_APPOINTMENT';
ALTER TYPE "NotificationType" ADD VALUE 'SETTER_TEMPLATE';
ALTER TYPE "NotificationType" ADD VALUE 'SETTER_REPORT';

-- AlterEnum
ALTER TYPE "SuppressionScope" ADD VALUE 'PHONE';

-- AlterTable
ALTER TABLE "Lead" ADD COLUMN     "answers" JSONB,
ADD COLUMN     "contactStoppedAt" TIMESTAMP(3),
ADD COLUMN     "duplicateOfLeadId" TEXT,
ADD COLUMN     "isTest" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "qualificationStatus" TEXT,
ADD COLUMN     "scoreDetails" JSONB,
ADD COLUMN     "whatsappConsentAt" TIMESTAMP(3),
ADD COLUMN     "whatsappConsentSource" TEXT,
ADD COLUMN     "whatsappConsentText" TEXT;

-- AlterTable
ALTER TABLE "Meeting" ADD COLUMN     "bookedBy" TEXT,
ADD COLUMN     "calendarConnectionId" TEXT,
ADD COLUMN     "calendarProvider" TEXT,
ADD COLUMN     "cancelledAt" TIMESTAMP(3),
ADD COLUMN     "externalEventId" TEXT,
ADD COLUMN     "idempotencyKey" TEXT,
ADD COLUMN     "leadId" TEXT,
ADD COLUMN     "qualified" BOOLEAN,
ADD COLUMN     "rescheduledFromId" TEXT,
ADD COLUMN     "timezone" TEXT;

-- AlterTable
ALTER TABLE "Notification" ADD COLUMN     "dedupeKey" TEXT;

-- CreateTable
CREATE TABLE "SetterConfig" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "status" "SetterStatus" NOT NULL DEFAULT 'DRAFT',
    "draft" JSONB NOT NULL,
    "publishedVersionNo" INTEGER,
    "revision" INTEGER NOT NULL DEFAULT 0,
    "updatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SetterConfig_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SetterConfigVersion" (
    "id" TEXT NOT NULL,
    "setterConfigId" TEXT NOT NULL,
    "versionNo" INTEGER NOT NULL,
    "definition" JSONB NOT NULL,
    "publishedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SetterConfigVersion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WaConnection" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "mode" "WaConnectionMode" NOT NULL,
    "status" "WaConnectionStatus" NOT NULL DEFAULT 'CONNECTED',
    "label" TEXT,
    "wabaId" TEXT,
    "wabaName" TEXT,
    "phoneNumberId" TEXT,
    "displayPhoneNumber" TEXT,
    "verifiedName" TEXT,
    "qualityRating" TEXT,
    "nameStatus" TEXT,
    "numberStatus" TEXT,
    "businessVerified" BOOLEAN,
    "credentialsCipher" TEXT,
    "connectedById" TEXT,
    "connectedAt" TIMESTAMP(3),
    "disconnectedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "lastErrorAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WaConnection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WaTemplate" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "baseName" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "language" TEXT NOT NULL DEFAULT 'de',
    "category" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "variables" TEXT[],
    "status" "WaTemplateStatus" NOT NULL DEFAULT 'DRAFT',
    "externalId" TEXT,
    "rejectionReason" TEXT,
    "submittedAt" TIMESTAMP(3),
    "syncedAt" TIMESTAMP(3),
    "syncAttempts" INTEGER NOT NULL DEFAULT 0,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WaTemplate_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WaConversation" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "leadId" TEXT,
    "contactId" TEXT,
    "phone" TEXT NOT NULL,
    "openKey" TEXT,
    "connectionId" TEXT,
    "setterVersionNo" INTEGER,
    "aiState" "WaAiState" NOT NULL DEFAULT 'ACTIVE',
    "phase" TEXT,
    "phaseHistory" JSONB,
    "humanOwnerId" TEXT,
    "takenOverAt" TIMESTAMP(3),
    "lastInboundAt" TIMESTAMP(3),
    "lastMessageAt" TIMESTAMP(3),
    "lastMessagePreview" TEXT,
    "lastOutboundAt" TIMESTAMP(3),
    "unreadCount" INTEGER NOT NULL DEFAULT 0,
    "optOutAt" TIMESTAMP(3),
    "followupStep" INTEGER NOT NULL DEFAULT 0,
    "awaitingReplySince" TIMESTAMP(3),
    "collected" JSONB,
    "source" TEXT NOT NULL,
    "offeredSlots" JSONB,
    "handoverReason" TEXT,
    "handoverSummary" JSONB,
    "rescheduleMeetingId" TEXT,
    "hotSince" TIMESTAMP(3),
    "hotReason" TEXT,
    "isSimulation" BOOLEAN NOT NULL DEFAULT false,
    "status" "WaConversationStatus" NOT NULL DEFAULT 'OPEN',
    "closedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WaConversation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WaMessage" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "direction" "WaDirection" NOT NULL,
    "author" TEXT NOT NULL,
    "authorUserId" TEXT,
    "body" TEXT NOT NULL,
    "templateId" TEXT,
    "templateParams" TEXT[],
    "kind" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "meta" JSONB,
    "status" "WaMessageStatus" NOT NULL,
    "blockReason" TEXT,
    "error" TEXT,
    "externalMessageId" TEXT,
    "idempotencyKey" TEXT,
    "scheduledFor" TIMESTAMP(3),
    "sentAt" TIMESTAMP(3),
    "deliveredAt" TIMESTAMP(3),
    "readAt" TIMESTAMP(3),
    "isSimulation" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WaMessage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WaWebhookEvent" (
    "id" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "externalEventId" TEXT NOT NULL,
    "organizationId" TEXT,
    "eventType" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WaWebhookEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CalendarConnection" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "provider" "CalendarProvider" NOT NULL,
    "status" "WaConnectionStatus" NOT NULL DEFAULT 'CONNECTED',
    "accountLabel" TEXT,
    "calendarId" TEXT,
    "calendarName" TEXT,
    "credentialsCipher" TEXT,
    "connectedById" TEXT,
    "connectedAt" TIMESTAMP(3),
    "lastError" TEXT,
    "lastErrorAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CalendarConnection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ContactConsent" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "contactId" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "text" TEXT,
    "source" TEXT,
    "grantedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ContactConsent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SetterSimulationRun" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "versionNo" INTEGER,
    "scenario" TEXT NOT NULL,
    "testLead" JSONB,
    "transcript" JSONB NOT NULL,
    "outcome" JSONB,
    "rating" INTEGER,
    "corrections" JSONB,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SetterSimulationRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SetterReactivation" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "segment" TEXT NOT NULL,
    "minAgeDays" INTEGER NOT NULL,
    "maxLeads" INTEGER NOT NULL,
    "templateId" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "selected" INTEGER NOT NULL DEFAULT 0,
    "queued" INTEGER NOT NULL DEFAULT 0,
    "skipped" JSONB,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "SetterReactivation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Job" (
    "id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "organizationId" TEXT,
    "runAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "priority" INTEGER NOT NULL DEFAULT 0,
    "singletonKey" TEXT,
    "status" "JobStatus" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "maxAttempts" INTEGER NOT NULL DEFAULT 5,
    "lockedUntil" TIMESTAMP(3),
    "lastError" TEXT,
    "finishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Job_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PlatformFlag" (
    "key" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "updatedById" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PlatformFlag_pkey" PRIMARY KEY ("key")
);

-- CreateIndex
CREATE UNIQUE INDEX "SetterConfig_organizationId_key" ON "SetterConfig"("organizationId");

-- CreateIndex
CREATE UNIQUE INDEX "SetterConfigVersion_setterConfigId_versionNo_key" ON "SetterConfigVersion"("setterConfigId", "versionNo");

-- CreateIndex
CREATE UNIQUE INDEX "WaConnection_phoneNumberId_key" ON "WaConnection"("phoneNumberId");

-- CreateIndex
CREATE INDEX "WaConnection_organizationId_status_idx" ON "WaConnection"("organizationId", "status");

-- CreateIndex
CREATE INDEX "WaTemplate_organizationId_baseName_idx" ON "WaTemplate"("organizationId", "baseName");

-- CreateIndex
CREATE UNIQUE INDEX "WaTemplate_organizationId_name_language_key" ON "WaTemplate"("organizationId", "name", "language");

-- CreateIndex
CREATE UNIQUE INDEX "WaConversation_openKey_key" ON "WaConversation"("openKey");

-- CreateIndex
CREATE INDEX "WaConversation_organizationId_lastMessageAt_idx" ON "WaConversation"("organizationId", "lastMessageAt");

-- CreateIndex
CREATE INDEX "WaConversation_organizationId_status_aiState_idx" ON "WaConversation"("organizationId", "status", "aiState");

-- CreateIndex
CREATE INDEX "WaConversation_organizationId_contactId_idx" ON "WaConversation"("organizationId", "contactId");

-- CreateIndex
CREATE UNIQUE INDEX "WaMessage_externalMessageId_key" ON "WaMessage"("externalMessageId");

-- CreateIndex
CREATE INDEX "WaMessage_conversationId_createdAt_idx" ON "WaMessage"("conversationId", "createdAt");

-- CreateIndex
CREATE INDEX "WaMessage_organizationId_status_scheduledFor_idx" ON "WaMessage"("organizationId", "status", "scheduledFor");

-- CreateIndex
CREATE INDEX "WaMessage_organizationId_direction_sentAt_idx" ON "WaMessage"("organizationId", "direction", "sentAt");

-- CreateIndex
CREATE UNIQUE INDEX "WaMessage_organizationId_idempotencyKey_key" ON "WaMessage"("organizationId", "idempotencyKey");

-- CreateIndex
CREATE INDEX "WaWebhookEvent_createdAt_idx" ON "WaWebhookEvent"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "WaWebhookEvent_provider_externalEventId_key" ON "WaWebhookEvent"("provider", "externalEventId");

-- CreateIndex
CREATE INDEX "CalendarConnection_organizationId_status_idx" ON "CalendarConnection"("organizationId", "status");

-- CreateIndex
CREATE INDEX "ContactConsent_organizationId_channel_status_idx" ON "ContactConsent"("organizationId", "channel", "status");

-- CreateIndex
CREATE UNIQUE INDEX "ContactConsent_contactId_channel_key" ON "ContactConsent"("contactId", "channel");

-- CreateIndex
CREATE INDEX "SetterSimulationRun_organizationId_createdAt_idx" ON "SetterSimulationRun"("organizationId", "createdAt");

-- CreateIndex
CREATE INDEX "SetterReactivation_organizationId_createdAt_idx" ON "SetterReactivation"("organizationId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "Job_singletonKey_key" ON "Job"("singletonKey");

-- CreateIndex
CREATE INDEX "Job_status_runAt_idx" ON "Job"("status", "runAt");

-- CreateIndex
CREATE INDEX "Job_type_status_idx" ON "Job"("type", "status");

-- CreateIndex
CREATE UNIQUE INDEX "Meeting_idempotencyKey_key" ON "Meeting"("idempotencyKey");

-- CreateIndex
CREATE INDEX "Meeting_leadId_startAt_idx" ON "Meeting"("leadId", "startAt");

-- CreateIndex
CREATE UNIQUE INDEX "Notification_organizationId_userId_dedupeKey_key" ON "Notification"("organizationId", "userId", "dedupeKey");

-- AddForeignKey
ALTER TABLE "Meeting" ADD CONSTRAINT "Meeting_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SetterConfig" ADD CONSTRAINT "SetterConfig_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SetterConfigVersion" ADD CONSTRAINT "SetterConfigVersion_setterConfigId_fkey" FOREIGN KEY ("setterConfigId") REFERENCES "SetterConfig"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaConnection" ADD CONSTRAINT "WaConnection_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaTemplate" ADD CONSTRAINT "WaTemplate_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaConversation" ADD CONSTRAINT "WaConversation_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaConversation" ADD CONSTRAINT "WaConversation_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "Lead"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaMessage" ADD CONSTRAINT "WaMessage_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaMessage" ADD CONSTRAINT "WaMessage_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "WaConversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CalendarConnection" ADD CONSTRAINT "CalendarConnection_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContactConsent" ADD CONSTRAINT "ContactConsent_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContactConsent" ADD CONSTRAINT "ContactConsent_contactId_fkey" FOREIGN KEY ("contactId") REFERENCES "Contact"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SetterSimulationRun" ADD CONSTRAINT "SetterSimulationRun_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SetterReactivation" ADD CONSTRAINT "SetterReactivation_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
