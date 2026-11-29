import { route } from "@/lib/api/route";
import { sendTestPush } from "@/server/services/push-devices";

/** Test-Push an alle eigenen Geräte. */
export const POST = route(async ({ ctx }) => sendTestPush(ctx));
