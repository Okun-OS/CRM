import "server-only";
import { z } from "zod";
import { prisma } from "@/lib/db";
import type { ActorContext } from "@/lib/context";
import { ValidationError } from "@/lib/api/errors";
import { pushPublicKey, sendPushToUser } from "@/server/integrations/web-push";

/**
 * Geräte, auf denen eine Person Push-Nachrichten erlaubt hat. Anmelden kann
 * nur die Person selbst in ihrem Browser — der Browser fragt dabei um
 * Erlaubnis. Eine Administratorin kann festlegen, *worüber* jemand Push
 * bekommt, aber kein Gerät für andere anmelden.
 */

/**
 * Nur die Push-Dienste der Browser-Hersteller. Der Server schickt an diese
 * Adresse eine Anfrage — beliebige Adressen wären ein Einfallstor (SSRF).
 */
const PUSH_HOSTS = [
  /^fcm\.googleapis\.com$/,
  /^android\.googleapis\.com$/,
  /^([a-z0-9-]+\.)*push\.services\.mozilla\.com$/,
  /^([a-z0-9-]+\.)*push\.apple\.com$/,
  /^([a-z0-9-]+\.)*notify\.windows\.com$/,
];

export function isPushServiceEndpoint(endpoint: string): boolean {
  try {
    const url = new URL(endpoint);
    return url.protocol === "https:" && !url.port && PUSH_HOSTS.some((pattern) => pattern.test(url.hostname));
  } catch {
    return false;
  }
}

export const pushSubscriptionSchema = z.object({
  endpoint: z
    .string()
    .trim()
    .max(2000)
    .refine(isPushServiceEndpoint, "Diese Push-Adresse stammt nicht von einem bekannten Push-Dienst."),
  keys: z.object({
    p256dh: z.string().trim().min(20).max(200),
    auth: z.string().trim().min(8).max(100),
  }),
  label: z.string().trim().max(80).optional(),
});

function devicesOf(userId: string) {
  return prisma.pushSubscription
    .findMany({ where: { userId }, orderBy: { createdAt: "asc" }, select: { id: true, label: true, createdAt: true, lastUsedAt: true } })
    .then((rows) =>
      rows.map((row) => ({
        id: row.id,
        label: row.label,
        createdAt: row.createdAt.toISOString(),
        lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
      })),
    );
}

export async function getPushSetup(ctx: ActorContext) {
  const [publicKey, devices] = await Promise.all([pushPublicKey(), devicesOf(ctx.userId)]);
  return { publicKey, devices };
}

/** Gerät anmelden. Dieselbe Browser-Adresse gehört danach dieser Person. */
export async function registerPushDevice(ctx: ActorContext, input: z.input<typeof pushSubscriptionSchema>) {
  const data = pushSubscriptionSchema.parse(input);
  await prisma.pushSubscription.upsert({
    where: { endpoint: data.endpoint },
    create: { userId: ctx.userId, endpoint: data.endpoint, p256dh: data.keys.p256dh, auth: data.keys.auth, label: data.label || null },
    update: { userId: ctx.userId, p256dh: data.keys.p256dh, auth: data.keys.auth, label: data.label || null },
  });
  return { devices: await devicesOf(ctx.userId) };
}

export const pushRemoveSchema = z.object({ id: z.string().trim().max(40).optional(), endpoint: z.string().trim().max(2000).optional() });

/** Gerät abmelden — nur eigene. */
export async function removePushDevice(ctx: ActorContext, input: z.input<typeof pushRemoveSchema>) {
  const data = pushRemoveSchema.parse(input);
  if (!data.id && !data.endpoint) throw ValidationError("Welches Gerät soll abgemeldet werden?");
  await prisma.pushSubscription.deleteMany({
    where: { userId: ctx.userId, ...(data.id ? { id: data.id } : { endpoint: data.endpoint }) },
  });
  return { devices: await devicesOf(ctx.userId) };
}

export async function sendTestPush(ctx: ActorContext) {
  const devices = await prisma.pushSubscription.count({ where: { userId: ctx.userId } });
  if (devices === 0) throw ValidationError("Auf keinem Gerät ist Push aktiviert. Bitte erst „Push auf diesem Gerät aktivieren“.");
  const result = await sendPushToUser(ctx.userId, {
    title: "Test aus OKUN CRM",
    body: "So sehen Benachrichtigungen auf diesem Gerät aus.",
    url: "/settings/profile",
    tag: "push-test",
  });
  return { ...result, devices: await devicesOf(ctx.userId) };
}
