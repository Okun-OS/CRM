import { route, readBody } from "@/lib/api/route";
import { pushRemoveSchema, removePushDevice } from "@/server/services/push-devices";

/** Ein eigenes Gerät von Push abmelden. */
export const POST = route(async ({ req, ctx }) => removePushDevice(ctx, await readBody(req, pushRemoveSchema)));
