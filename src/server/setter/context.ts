import "server-only";
import { prisma } from "@/lib/db";
import type { ActorContext } from "@/lib/context";
import { contextForApiKey } from "@/server/services/api-keys";

/**
 * Kontext für Arbeit, die der Setter selbst tut (Jobs, Webhook): im Namen
 * des Arbeitsbereichs, mit einer verantwortlichen Person (bevorzugt die
 * genannte, sonst eine Administratorin) — wie bei Meta Lead Ads.
 */
export async function setterSystemContext(organizationId: string, preferUserId: string | null = null): Promise<ActorContext> {
  const organization = await prisma.organization.findUniqueOrThrow({ where: { id: organizationId }, select: { name: true } });
  return contextForApiKey(
    {
      keyId: "whatsapp-setter",
      keyName: "WhatsApp-Setter",
      organizationId,
      organizationName: organization.name,
      organizationActive: true,
      scopes: [],
      createdById: preferUserId,
    },
    { preferCreator: true },
  );
}
