import "server-only";
import webpush from "web-push";
import { prisma } from "@/lib/db";
import { env } from "@/lib/env";
import { decryptSecret, encryptSecret } from "@/lib/crypto";
import { logError, logInfo } from "@/lib/logger";
import { Prisma } from "@/generated/prisma/client";

/**
 * Push-Nachrichten an Browser und Handys (Web Push mit VAPID).
 *
 * Die VAPID-Schlüssel erzeugt der Server beim ersten Bedarf selbst und legt
 * sie verschlüsselt in der Datenbank ab — auf Railway ist nichts
 * einzurichten. Wer feste Schlüssel will, setzt VAPID_PUBLIC_KEY und
 * VAPID_PRIVATE_KEY. Wechseln die Schlüssel, müssen alle Geräte Push neu
 * aktivieren; deshalb werden sie nie automatisch erneuert.
 */

type VapidKeys = { publicKey: string; privateKey: string };

const SECRET_KEY = "vapid";
const state = globalThis as unknown as { okunVapid?: Promise<VapidKeys> };

async function loadOrCreateKeys(): Promise<VapidKeys> {
  const fromEnv = { publicKey: process.env.VAPID_PUBLIC_KEY?.trim(), privateKey: process.env.VAPID_PRIVATE_KEY?.trim() };
  if (fromEnv.publicKey && fromEnv.privateKey) return fromEnv as VapidKeys;

  const stored = await prisma.platformSecret.findUnique({ where: { key: SECRET_KEY } });
  if (stored) return JSON.parse(decryptSecret(stored.value)) as VapidKeys;

  const keys = webpush.generateVAPIDKeys();
  try {
    await prisma.platformSecret.create({ data: { key: SECRET_KEY, value: encryptSecret(JSON.stringify(keys)) } });
    logInfo("push.vapid_keys_created", {});
    return keys;
  } catch (error) {
    // Eine zweite Instanz war schneller — deren Schlüssel gelten.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      const winner = await prisma.platformSecret.findUniqueOrThrow({ where: { key: SECRET_KEY } });
      return JSON.parse(decryptSecret(winner.value)) as VapidKeys;
    }
    throw error;
  }
}

function vapidKeys(): Promise<VapidKeys> {
  state.okunVapid ??= loadOrCreateKeys().catch((error) => {
    state.okunVapid = undefined;
    throw error;
  });
  return state.okunVapid;
}

/** Öffentlicher Schlüssel für `pushManager.subscribe` im Browser. */
export async function pushPublicKey(): Promise<string> {
  return (await vapidKeys()).publicKey;
}

/** Kontakt für die Push-Dienste (Apple verlangt https: oder mailto:). */
function vapidSubject(): string {
  const explicit = process.env.VAPID_SUBJECT?.trim();
  if (explicit) return explicit;
  const appUrl = env().APP_URL;
  if (appUrl.startsWith("https://")) return appUrl;
  const mailFrom = process.env.MAIL_FROM?.trim();
  return mailFrom ? `mailto:${mailFrom}` : "mailto:push@example.com";
}

export type PushPayload = {
  title: string;
  body?: string | null;
  /** Wohin ein Tipp auf die Nachricht führt, relativ zur CRM-Adresse. */
  url?: string | null;
  /** Gleiche Kennung ersetzt eine ältere Nachricht statt eine zweite zu zeigen. */
  tag?: string;
};

/**
 * Schickt eine Nachricht an alle Geräte der Person. Abgelaufene Geräte
 * (Push-Dienst meldet 404/410) werden entfernt. Wirft nie.
 */
export async function sendPushToUser(userId: string, payload: PushPayload): Promise<{ sent: number; failed: number }> {
  const devices = await prisma.pushSubscription.findMany({ where: { userId } });
  if (devices.length === 0) return { sent: 0, failed: 0 };

  let keys: VapidKeys;
  try {
    keys = await vapidKeys();
  } catch (error) {
    logError("push.vapid_unavailable", error);
    return { sent: 0, failed: devices.length };
  }

  const body = JSON.stringify({
    title: payload.title.slice(0, 120),
    body: payload.body?.slice(0, 240) ?? "",
    url: payload.url ?? "/",
    tag: payload.tag,
  });

  let sent = 0;
  let failed = 0;
  for (const device of devices) {
    try {
      await webpush.sendNotification({ endpoint: device.endpoint, keys: { p256dh: device.p256dh, auth: device.auth } }, body, {
        TTL: 6 * 60 * 60,
        urgency: "high",
        timeout: 10_000,
        vapidDetails: { subject: vapidSubject(), publicKey: keys.publicKey, privateKey: keys.privateKey },
      });
      sent++;
      await prisma.pushSubscription.update({ where: { id: device.id }, data: { lastUsedAt: new Date() } }).catch(() => undefined);
    } catch (error) {
      failed++;
      const status = (error as { statusCode?: number }).statusCode;
      if (status === 404 || status === 410) {
        // Gerät abgemeldet oder Browser-Daten gelöscht: nicht weiter versuchen.
        await prisma.pushSubscription.delete({ where: { id: device.id } }).catch(() => undefined);
      } else {
        logError("push.send_failed", error, { userId, status: status ?? null });
      }
    }
  }
  return { sent, failed };
}
