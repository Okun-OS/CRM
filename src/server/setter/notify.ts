import "server-only";
import { prisma } from "@/lib/db";
import type { ActorContext } from "@/lib/context";
import { roleHasPermission } from "@/lib/rbac";
import type { NotificationType } from "@/generated/prisma/enums";
import { notify } from "@/server/services/notifications";

/** Alle aktiven Mitglieder, die den Setter verwalten dürfen. */
export async function setterManagers(organizationId: string): Promise<string[]> {
  const members = await prisma.membership.findMany({
    where: { organizationId, status: "ACTIVE" },
    select: { userId: true, role: true },
  });
  return members.filter((member) => roleHasPermission(member.role, "setter.manage")).map((member) => member.userId);
}

/**
 * Wer bei einem Gespräch Bescheid bekommt: wer es übernommen hat, sonst die
 * Lead-Verantwortliche, sonst der Ansprechpartner aus der Buchung, sonst alle
 * Setter-Verwaltenden.
 */
export async function conversationRecipients(
  organizationId: string,
  input: { humanOwnerId?: string | null; leadOwnerId?: string | null; staffUserId?: string | null },
): Promise<string[]> {
  for (const candidate of [input.humanOwnerId, input.leadOwnerId, input.staffUserId]) {
    if (!candidate) continue;
    const active = await prisma.membership.findFirst({ where: { organizationId, userId: candidate, status: "ACTIVE" }, select: { id: true } });
    if (active) return [candidate];
  }
  return setterManagers(organizationId);
}

export async function notifyUsers(
  ctx: ActorContext,
  userIds: string[],
  input: { type: NotificationType; title: string; body?: string; link?: string; entityType?: string; entityId?: string; dedupeKey?: string },
): Promise<void> {
  for (const userId of Array.from(new Set(userIds))) await notify(ctx, { ...input, userId });
}
