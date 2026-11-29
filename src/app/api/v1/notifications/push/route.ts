import { route, readBody } from "@/lib/api/route";
import { getPushSetup, pushSubscriptionSchema, registerPushDevice } from "@/server/services/push-devices";

/** Öffentlicher VAPID-Schlüssel und die eigenen Push-Geräte. */
export const GET = route(async ({ ctx }) => getPushSetup(ctx));

/** Dieses Gerät für Push anmelden (Daten aus `pushManager.subscribe`). */
export const POST = route(async ({ req, ctx }) => registerPushDevice(ctx, await readBody(req, pushSubscriptionSchema)));
