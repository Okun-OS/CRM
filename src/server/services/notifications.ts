import { z } from "zod";
import { Prisma } from "@/generated/prisma/client";
import type { NotificationType } from "@/generated/prisma/enums";
import { prisma } from "@/lib/db";
import type { ActorContext } from "@/lib/context";
import { scope } from "@/lib/tenant";
import { logError } from "@/lib/logger";
import { paginate, paginationSchema, skipTake } from "@/lib/api/pagination";
import { eventForNotificationType, type NotificationEventKey } from "@/lib/notification-events";
import { channelsFor, watchersOf } from "./notification-preferences";

/** Laufende Push-Zustellungen — damit Tests darauf warten können. */
const pendingPushes = new Set<Promise<unknown>>();
export async function settlePushes(): Promise<void> {
  await Promise.allSettled([...pendingPushes]);
}

/**
 * Benachrichtigt eine Person — in der Glocke und/oder per Push, je nach ihren
 * Einstellungen (`notification-preferences.ts`). Das auslösende Ereignis wird
 * dabei nie aufgehalten: Push geht im Hintergrund raus, Fehler werden nur
 * protokolliert.
 *
 * `event` überschreibt, welche Einstellung gilt (z. B. „Jeder neue
 * Meta-Lead“); mehrere Ereignisse werden zusammengefasst.
 */
export async function notify(
  ctx: ActorContext,
  input: {
    userId: string;
    type: NotificationType;
    title: string;
    body?: string;
    link?: string;
    entityType?: string;
    entityId?: string;
    event?: NotificationEventKey | NotificationEventKey[];
    /** Gegen Mehrfachmeldungen: derselbe Schlüssel erreicht dieselbe Person nur einmal. */
    dedupeKey?: string;
  },
): Promise<void> {
  try {
    const event = input.event ?? eventForNotificationType(input.type);
    const channels = event
      ? await channelsFor(ctx.organizationId, input.userId, event)
      : await activeMember(ctx.organizationId, input.userId).then((active) => ({ inApp: active, push: false, email: false }));

    if (input.dedupeKey) {
      const seen = await prisma.notification.findFirst({
        where: { organizationId: ctx.organizationId, userId: input.userId, dedupeKey: input.dedupeKey },
        select: { id: true },
      });
      if (seen) return;
    }

    if (channels.inApp) {
      try {
        await prisma.notification.create({
          data: {
            organizationId: ctx.organizationId,
            userId: input.userId,
            type: input.type,
            title: input.title,
            body: input.body,
            link: input.link,
            entityType: input.entityType,
            entityId: input.entityId,
            dedupeKey: input.dedupeKey,
          },
        });
      } catch (error) {
        // Gleichzeitig schon gemeldet (dedupeKey) — dann nicht noch einmal pushen.
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") return;
        throw error;
      }
    }

    if (channels.push) {
      const delivery = import("@/server/integrations/web-push")
        .then(({ sendPushToUser }) =>
          sendPushToUser(input.userId, {
            title: input.title,
            body: input.body,
            url: input.link,
            tag: input.entityId ? `${input.entityType ?? "crm"}-${input.entityId}` : undefined,
          }),
        )
        .catch((error) => logError("notification.push_failed", error, { type: input.type }));
      pendingPushes.add(delivery);
      void delivery.finally(() => pendingPushes.delete(delivery));
    }
  } catch (error) {
    logError("notification.create_failed", error, { type: input.type });
  }
}

async function activeMember(organizationId: string, userId: string): Promise<boolean> {
  const membership = await prisma.membership.findFirst({ where: { userId, organizationId, status: "ACTIVE" }, select: { id: true } });
  return Boolean(membership);
}

/**
 * Alle, die ein Ereignis ausdrücklich abonniert haben (z. B. „Jeder neue
 * Meta-Lead“) — außer denen, die schon persönlich benachrichtigt wurden.
 */
export async function notifyWatchers(
  ctx: ActorContext,
  event: NotificationEventKey,
  except: string[],
  input: Omit<Parameters<typeof notify>[1], "userId" | "event">,
): Promise<void> {
  try {
    const watchers = await watchersOf(ctx.organizationId, event);
    for (const { userId } of watchers.filter((watcher) => !except.includes(watcher.userId))) await notify(ctx, { ...input, userId, event });
  } catch (error) {
    logError("notification.watchers_failed", error, { event });
  }
}

export const notificationQuerySchema = paginationSchema.extend({
  unreadOnly: z.coerce.boolean().default(false),
});

export async function listNotifications(ctx: ActorContext, query: z.infer<typeof notificationQuerySchema>) {
  const where = {
    ...scope(ctx),
    userId: ctx.userId,
    ...(query.unreadOnly ? { readAt: null } : {}),
  };

  const [rows, total, unread] = await Promise.all([
    prisma.notification.findMany({ where, orderBy: { createdAt: "desc" }, ...skipTake(query) }),
    prisma.notification.count({ where }),
    prisma.notification.count({ where: { ...scope(ctx), userId: ctx.userId, readAt: null } }),
  ]);

  const page = paginate(
    rows.map((row) => ({
      id: row.id,
      type: row.type,
      title: row.title,
      body: row.body,
      link: row.link,
      readAt: row.readAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
    })),
    total,
    query,
  );

  return { ...page, unread };
}

export async function markNotificationRead(ctx: ActorContext, id: string) {
  await prisma.notification.updateMany({
    where: { id, ...scope(ctx), userId: ctx.userId, readAt: null },
    data: { readAt: new Date() },
  });
}

export async function markAllNotificationsRead(ctx: ActorContext) {
  await prisma.notification.updateMany({
    where: { ...scope(ctx), userId: ctx.userId, readAt: null },
    data: { readAt: new Date() },
  });
}
